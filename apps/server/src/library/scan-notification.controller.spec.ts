import {
  ConflictException,
  INestApplication,
  Logger,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { APP_CONFIG } from '../config/app-config';
import { AuthGuard } from '../auth/guards/auth.guard';
import { GrantsGuard } from '../auth/guards/grants.guard';
import { ACCESS_COOKIE } from '../auth/auth-cookies';
import { HttpExceptionLogFilter } from '../logging/http-exception-log.filter';
import { LibraryController } from './library.controller';
import { LibraryService } from './library.service';
import { ScanNotificationController } from './scan-notification.controller';
import { ScanNotificationGuard } from './scan-notification.guard';

describe('scan notifications over HTTP', () => {
  let app: INestApplication;
  const secret = 'test-secret-'.repeat(4);
  const config = { scanNotificationToken: secret };
  const library = {
    requestNotifiedScan: jest.fn(),
    enqueueScan: jest.fn(),
    listRoots: jest.fn().mockResolvedValue([]),
  };
  const id = '01900000-0000-7000-8000-000000000001';
  const url = `/api/v1/library/roots/${id}/scan-notification`;
  let logs: jest.SpyInstance[];
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ScanNotificationController, LibraryController],
      providers: [
        ScanNotificationGuard,
        { provide: APP_CONFIG, useValue: config },
        { provide: LibraryService, useValue: library },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    const reflector = new Reflector();
    app.useGlobalGuards(
      new AuthGuard(
        reflector,
        {
          verifyAccessToken: async () => ({ userId: 'admin', tokenVersion: 0 }),
        } as never,
        {
          findById: async () => ({
            id: 'admin',
            isAdmin: true,
            tokenVersion: 0,
          }),
        } as never,
      ),
      new GrantsGuard(reflector),
    );
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionLogFilter(app.getHttpAdapter()));
    await app.init();
  });
  beforeEach(() => {
    config.scanNotificationToken = secret;
    library.requestNotifiedScan.mockReset().mockResolvedValue('accepted');
    logs = ['log', 'warn', 'error'].map((method) =>
      jest
        .spyOn(Logger.prototype, method as 'log')
        .mockImplementation(() => {}),
    );
  });
  afterEach(() => {
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(
      secret,
    );
    logs.forEach((log) => log.mockRestore());
  });
  afterAll(async () => {
    await app.close();
  });
  it('is disabled before credentials and root validation', async () => {
    config.scanNotificationToken = '';
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', `Bearer ${secret}`)
      .expect(404);
    expect(library.requestNotifiedScan).not.toHaveBeenCalled();
  });
  it.each([
    undefined,
    'Basic nope',
    'Bearer wrong',
    `Bearer ${secret}, Bearer ${secret}`,
    `Bearer ${secret} extra`,
  ])('rejects credential %s before UUID parsing', async (authorization) => {
    const req = request(app.getHttpServer()).post(url.replace(id, 'invalid'));
    if (authorization) req.set('Authorization', authorization);
    const response = await req.expect(401);
    expect(JSON.stringify(response.body)).not.toContain(secret);
    expect(library.requestNotifiedScan).not.toHaveBeenCalled();
  });
  it('rejects duplicate headers and cookies alone', async () => {
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', [
        `Bearer ${secret}`,
        `Bearer ${secret}`,
      ] as unknown as string)
      .expect(401);
    await request(app.getHttpServer())
      .post(url)
      .set('Cookie', `${ACCESS_COOKIE}=session`)
      .expect(401);
    expect(library.requestNotifiedScan).not.toHaveBeenCalled();
  });
  it('validates UUID after authentication and accepts only the selected root', async () => {
    await request(app.getHttpServer())
      .post(url.replace(id, 'invalid'))
      .set('Authorization', `Bearer ${secret}`)
      .expect(400);
    expect(library.requestNotifiedScan).not.toHaveBeenCalled();
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', `bEaReR ${secret}`)
      .expect(202, { accepted: true });
    expect(library.requestNotifiedScan).toHaveBeenCalledTimes(1);
    expect(library.requestNotifiedScan).toHaveBeenCalledWith(id);
  });
  it('reports busy with retry guidance', async () => {
    library.requestNotifiedScan.mockResolvedValue('busy');
    const res = await request(app.getHttpServer())
      .post(url)
      .set('Authorization', `Bearer ${secret}`)
      .expect(409);
    expect(res.body.code).toBe('SCAN_BUSY');
    expect(res.headers['retry-after']).toBe('30');
  });
  it.each([
    new NotFoundException(),
    new ConflictException({ code: 'ROOT_DISABLED' }),
  ])('propagates root errors', async (error) => {
    library.requestNotifiedScan.mockRejectedValue(error);
    const res = await request(app.getHttpServer())
      .post(url)
      .set('Authorization', `Bearer ${secret}`)
      .expect(error.getStatus());
    if (error.getStatus() === 409) expect(res.body.code).toBe('ROOT_DISABLED');
  });
  it('does not claim acceptance on database errors', async () => {
    library.requestNotifiedScan.mockRejectedValue(
      new Error('database unavailable'),
    );
    await request(app.getHttpServer())
      .post(url)
      .set('Authorization', `Bearer ${secret}`)
      .expect(500);
  });
  it('keeps machine credentials isolated from session routes', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/library/roots')
      .set('Authorization', `Bearer ${secret}`)
      .expect(401);
    await request(app.getHttpServer())
      .post(`/api/v1/library/roots/${id}/scan`)
      .set('Authorization', `Bearer ${secret}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/v1/library/roots')
      .set('Cookie', `${ACCESS_COOKIE}=session`)
      .expect(200);
    await request(app.getHttpServer())
      .post(`/api/v1/library/roots/${id}/scan`)
      .set('Cookie', `${ACCESS_COOKIE}=session`)
      .expect(202);
  });
});
