import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import sharp from 'sharp';
import { mkdtemp, mkdir, rename, rm } from 'fs/promises';
import { join } from 'path';
import { APP_CONFIG, loadAppConfig } from '../src/config/app-config';
import { AuthGuard } from '../src/auth/guards/auth.guard';
import { GrantsGuard } from '../src/auth/guards/grants.guard';
import { ScanNotificationController } from '../src/library/scan-notification.controller';
import { ScanNotificationGuard } from '../src/library/scan-notification.guard';
import { ScannerService } from '../src/library/scanner.service';
import { IngestService } from '../src/library/ingest.service';
import { ScanRootHandler } from '../src/library/handlers/scan-root.handler';
import { IngestFileHandler } from '../src/library/handlers/ingest-file.handler';
import { JobHandlerRegistry } from '../src/jobs/job-handler';
import { MetadataExtractorService } from '../src/media/metadata-extractor.service';
import { ThumbnailService } from '../src/media/thumbnail.service';
import { ThumbnailStore } from '../src/media/thumbnail-store';
import { MotionPhotoService } from '../src/media/motion-photo.service';
import { MlClientService } from '../src/ml/ml-client.service';
import { ScanSchedulerService } from '../src/library/scan-scheduler.service';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { LibraryService } from '../src/library/library.service';
import { JobQueueService } from '../src/jobs/job-queue.service';
import { job, libraryRoot, asset, assetFile } from '../src/database/schema';
import { captionDatabase } from './caption-database';

function barrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function bounded(promise: Promise<void>): Promise<void> {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Transaction barrier timed out')),
          5000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('scan notification admission in PostgreSQL', () => {
  let fixture: Awaited<ReturnType<typeof captionDatabase>>;
  let queue: JobQueueService;
  let library: LibraryService;
  let rootId: string;
  let app: INestApplication;
  const config = loadAppConfig({
    DATABASE_URL: 'postgres://unused',
    AUTH_TOKEN_SECRET: 'a'.repeat(32),
    SCAN_NOTIFICATION_TOKEN: 'b'.repeat(32),
  });
  const notify = (id = rootId) =>
    request(app.getHttpServer())
      .post(`/api/v1/library/roots/${id}/scan-notification`)
      .set('Authorization', `Bearer ${config.scanNotificationToken}`);
  beforeAll(async () => {
    fixture = await captionDatabase();
    queue = new JobQueueService(fixture.db);
    library = new LibraryService(fixture.db, config, queue);
    const module = await Test.createTestingModule({
      controllers: [ScanNotificationController],
      providers: [
        ScanNotificationGuard,
        { provide: APP_CONFIG, useValue: config },
        { provide: LibraryService, useValue: library },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalGuards(
      new AuthGuard(new Reflector(), {} as never, {} as never),
      new GrantsGuard(new Reflector()),
    );
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
  });
  beforeEach(async () => {
    await fixture.db.delete(job);
    rootId = randomUUID();
    await fixture.db
      .insert(libraryRoot)
      .values({
        id: rootId,
        path: `/unused/${rootId}`,
        name: 'Notification tests',
      });
  });
  afterAll(async () => {
    await app?.close();
    await fixture?.close();
  });

  it('coalesces competing inserts and rejects running scans until completion', async () => {
    await Promise.all(
      Array.from({ length: 8 }, () => notify().expect(202, { accepted: true })),
    );
    const rows = await fixture.db.select().from(job);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'scan_root',
      payload: { rootId },
      priority: 10,
    });
    const claimed = await queue.claim('test');
    expect(claimed?.id).toBe(rows[0].id);
    expect(await library.requestNotifiedScan(rootId)).toBe('busy');
    await queue.complete(claimed!.id);
    expect(await library.requestNotifiedScan(rootId)).toBe('accepted');
    expect((await queue.claim('test'))?.id).not.toBe(claimed!.id);
  });

  it('keeps a coalesced row locked through admission commit so a claim cannot overtake it', async () => {
    await library.requestNotifiedScan(rootId);
    const entered = barrier(),
      finish = barrier();
    const admission = fixture.db.transaction(async (tx) => {
      expect(await queue.enqueueScanNotification(tx, rootId)).toBe('accepted');
      entered.release();
      await finish.promise;
    });
    try {
      await bounded(entered.promise);
      expect(await queue.claim('test')).toBeNull();
    } finally {
      finish.release();
      await admission;
    }
    expect(await queue.claim('test')).not.toBeNull();
  });

  it('sees a worker that wins the row lock first as busy', async () => {
    await library.requestNotifiedScan(rootId);
    const client = await fixture.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        "update job set status = 'running', lease_expires_at = now() + interval '10 minutes' where dedupe_key = $1",
        [`scan_root:${rootId}`],
      );
      const pending = library.requestNotifiedScan(rootId);
      await waitForLock();
      await client.query('commit');
      expect(await pending).toBe('busy');
    } finally {
      await client.query('rollback');
      client.release();
    }
  });

  async function waitForLock() {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const result = await fixture.pool.query(
        "select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
      );
      if (result.rowCount) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error('Expected database lock wait');
  }

  it.each(['disable', 'delete'])(
    'orders admission after a concurrent root %s',
    async (operation) => {
      const client = await fixture.pool.connect();
      try {
        await client.query('begin');
        await client.query(
          operation === 'disable'
            ? 'update library_root set enabled = false where id = $1'
            : 'delete from library_root where id = $1',
          [rootId],
        );
        const pending = library
          .requestNotifiedScan(rootId)
          .catch((error: unknown) => error);
        await waitForLock();
        await client.query('commit');
        expect(await pending).toMatchObject({
          status: operation === 'disable' ? 409 : 404,
        });
        expect(await fixture.db.select().from(job)).toHaveLength(0);
      } finally {
        await client.query('rollback');
        client.release();
      }
    },
  );

  it.each(['disable', 'delete'])(
    'holds the root lock through accepted admission before %s',
    async (operation) => {
      const entered = barrier(),
        finish = barrier();
      const original = queue.enqueueScanNotification.bind(queue);
      const spy = jest
        .spyOn(queue, 'enqueueScanNotification')
        .mockImplementation(async (tx, id) => {
          const result = await original(tx, id);
          entered.release();
          await finish.promise;
          return result;
        });
      const pending = library.requestNotifiedScan(rootId);
      let update: Promise<unknown> | undefined;
      try {
        await bounded(entered.promise);
        update = fixture.pool.query(
          operation === 'disable'
            ? 'update library_root set enabled = false where id = $1'
            : 'delete from library_root where id = $1',
          [rootId],
        );
        await waitForLock();
      } finally {
        finish.release();
        spy.mockRestore();
      }
      expect(await pending).toBe('accepted');
      await update;
      expect(await fixture.db.select().from(job)).toHaveLength(1);
    },
  );

  it('discovers a finalized photo on retry after a running scan passed its directory, with scheduling off', async () => {
    const directory = await mkdtemp(
      join(process.cwd(), '.scan-notification-test-'),
    );
    const extractor = new MetadataExtractorService();
    const entered = barrier(),
      finish = barrier();
    let pass: Promise<void> | undefined;
    const localConfig = { ...config, appDataDir: join(directory, 'data') };
    const ml = new MlClientService(localConfig);
    const scanner = new ScannerService(fixture.db, queue, ml);
    const scanSpy = jest.spyOn(scanner, 'scanRoot');
    const original = queue.enqueue.bind(queue);
    const enqueueSpy = jest
      .spyOn(queue, 'enqueue')
      .mockImplementation(async (type, payload, options) => {
        await original(type, payload, options);
        if (type === 'purge_trash') {
          entered.release();
          await finish.promise;
        }
      });
    try {
      const rootPath = join(directory, 'photos');
      await mkdir(rootPath);
      await fixture.db
        .update(libraryRoot)
        .set({ path: rootPath })
        .where(eq(libraryRoot.id, rootId));
      const otherId = randomUUID();
      await fixture.db
        .insert(libraryRoot)
        .values({
          id: otherId,
          path: join(directory, 'other'),
          name: 'Other root',
        });
      const schedule = { mode: 'off' as const, time: '03:00', weekday: 0 };
      await library.setSchedule(schedule);
      const scheduler = new ScanSchedulerService(fixture.db, config, library);
      await (
        scheduler as unknown as { enqueueDueScans(): Promise<void> }
      ).enqueueDueScans();
      expect(await fixture.db.select().from(job)).toHaveLength(0);
      await request(app.getHttpServer())
        .post(`/api/v1/library/roots/${rootId}/scan-notification`)
        .expect(401);
      await notify('invalid').expect(400);
      await notify(randomUUID()).expect(404);
      await fixture.db
        .update(libraryRoot)
        .set({ enabled: false })
        .where(eq(libraryRoot.id, rootId));
      const disabled = await notify().expect(409);
      expect(disabled.body.code).toBe('ROOT_DISABLED');
      await fixture.db
        .update(libraryRoot)
        .set({ enabled: true })
        .where(eq(libraryRoot.id, rootId));
      expect(scanSpy).not.toHaveBeenCalled();
      expect(await fixture.db.select().from(job)).toHaveLength(0);
      const registry = new JobHandlerRegistry();
      new ScanRootHandler(registry, scanner).onModuleInit();
      const ingest = new IngestService(
        fixture.db,
        extractor,
        new ThumbnailService(new ThumbnailStore(localConfig)),
        queue,
        ml,
        new MotionPhotoService(localConfig, fixture.db),
      );
      new IngestFileHandler(registry, ingest).onModuleInit();
      await notify().expect(202, { accepted: true });
      expect(scanSpy).not.toHaveBeenCalled();
      const first = (await queue.claim('test'))!;
      expect(first.type).toBe('scan_root');
      pass = registry.find(first.type)!.handle(first.payload);
      await bounded(entered.promise);
      await sharp({
        create: { width: 16, height: 16, channels: 3, background: '#fa8040' },
      })
        .jpeg()
        .toFile(join(directory, 'upload.tmp'));
      await rename(join(directory, 'upload.tmp'), join(rootPath, 'photo.jpg'));
      const busy = await notify().expect(409);
      expect(busy.body.code).toBe('SCAN_BUSY');
      expect(busy.headers['retry-after']).toBe('30');
      finish.release();
      await pass;
      await queue.complete(first.id);
      expect(await fixture.db.select().from(assetFile)).toHaveLength(0);
      await notify().expect(202);
      const second = (await queue.claim('test'))!;
      expect(second.type).toBe('scan_root');
      await registry.find(second.type)!.handle(second.payload);
      await queue.complete(second.id);
      const ingests = await fixture.db
        .select()
        .from(job)
        .where(eq(job.type, 'ingest_file'));
      expect(ingests).toHaveLength(1);
      // Maintenance jobs can precede ingest at equal priority; dispatch only the
      // scan/ingest handlers and leave their unrelated work for its own suites.
      for (let n = 0; n < 10; n++) {
        const next = await queue.claim('test');
        if (!next) break;
        if (next.type === 'ingest_file') {
          await registry.find(next.type)!.handle(next.payload);
          await queue.complete(next.id);
          break;
        }
        await queue.complete(next.id);
      }
      const files = await fixture.db.select().from(assetFile);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({
        rootId,
        relPath: 'photo.jpg',
        state: 'present',
      });
      const [photo] = await fixture.db
        .select()
        .from(asset)
        .where(eq(asset.id, files[0].assetId));
      expect(photo.stageThumbsAt).not.toBeNull();
      expect(photo.stageErrors).toBeNull();
      expect((await library.getSchedule()).schedule).toEqual(schedule);
      expect(
        (
          await fixture.db
            .select()
            .from(libraryRoot)
            .where(eq(libraryRoot.id, otherId))
        )[0].lastScanStartedAt,
      ).toBeNull();
      expect(
        (
          await fixture.db.select().from(job).where(eq(job.type, 'scan_root'))
        ).every((row) => (row.payload as { rootId: string }).rootId === rootId),
      ).toBe(true);
    } finally {
      finish.release();
      await pass?.catch(() => {});
      enqueueSpy.mockRestore();
      scanSpy.mockRestore();
      await extractor.onApplicationShutdown();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('rejects invalid targets, rolls admission back on failure and preserves generic dedupe', async () => {
    await expect(
      library.requestNotifiedScan(randomUUID()),
    ).rejects.toMatchObject({ status: 404 });
    await fixture.db
      .update(libraryRoot)
      .set({ enabled: false })
      .where(eq(libraryRoot.id, rootId));
    await expect(library.requestNotifiedScan(rootId)).rejects.toMatchObject({
      status: 409,
    });
    await expect(
      fixture.db.transaction(async (tx) => {
        await queue.enqueueScanNotification(tx, rootId);
        throw new Error('rollback');
      }),
    ).rejects.toThrow('rollback');
    expect(await fixture.db.select().from(job)).toHaveLength(0);
    await library.enqueueScan(rootId);
    const claimed = await queue.claim('test');
    await library.enqueueScan(rootId);
    expect(await fixture.db.select().from(job)).toHaveLength(1);
    expect((await fixture.db.select().from(job))[0].id).toBe(claimed!.id);
  });
});
