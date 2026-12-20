import { BadRequestException } from '@nestjs/common';
import { MemoriesService } from './memories.service';
import { PeopleService } from '../people/people.service';

/**
 * Regression cover for collection membership inserts.
 *
 * memory_asset and album_asset are keyed (collection_id, asset_id), so ONE
 * repeated id fails the whole insert. That is exactly what happened: a
 * look-back moment carried the same photo twice (an asset can have several
 * 'present' files when the same photo sits at two paths on the NAS), and
 * "Make a memory" answered with a 500.
 *
 * The root cause is fixed in the dashboard query, but a caller repeating an
 * id means that photo once — it must never take the request down.
 */

/** A pared-down stand-in for the Drizzle handle, capturing what gets inserted. */
function fakeDb() {
  const inserted: {
    memoryRow?: Record<string, unknown>;
    assetRows: Array<Record<string, unknown>>;
    journalRow?: Record<string, unknown>;
    insertCount: number;
  } = { assetRows: [], insertCount: 0 };
  let table = 0;
  const tx = {
    insert: () => ({
      values: (rows: Record<string, unknown> | Array<Record<string, unknown>>) => {
        // First insert in create() is the memory itself; the second is members.
        inserted.insertCount += 1;
        if (table++ === 0) {
          inserted.memoryRow = rows as Record<string, unknown>;
        } else if (Array.isArray(rows)) {
          inserted.assetRows = rows;
        } else {
          // A single (non-array) row after the memory is the journal entry.
          inserted.journalRow = rows;
        }
        return Promise.resolve();
      },
    }),
  };
  const db = {
    transaction: (fn: (t: typeof tx) => Promise<void>) => fn(tx),
    // resolveSpan's lookup: no rows, so it falls back to "now".
    select: () => ({ from: () => ({ where: () => Promise.resolve([]) }) }),
  };
  return { db, inserted };
}

describe('MemoriesService.create', () => {
  it('keeps a repeated asset id from failing the whole insert', async () => {
    const { db, inserted } = fakeDb();
    const service = new MemoriesService(db as never, {} as PeopleService);

    await service.create('user-1', 'Acadia, 2021', ['a', 'b', 'a', 'c', 'b']);

    expect(inserted.assetRows.map((row) => row.assetId)).toEqual(['a', 'b', 'c']);
  });

  it('keeps the first occurrence, so the caller-given order survives', async () => {
    const { db, inserted } = fakeDb();
    const service = new MemoriesService(db as never, {} as PeopleService);

    await service.create('user-1', 'Acadia', ['c', 'a', 'c', 'b']);

    expect(inserted.assetRows.map((row) => row.assetId)).toEqual(['c', 'a', 'b']);
    expect(inserted.assetRows.map((row) => row.sortOrder)).toEqual([0, 1, 2]);
  });

  it('takes its cover from the deduplicated list', async () => {
    const { db, inserted } = fakeDb();
    const service = new MemoriesService(db as never, {} as PeopleService);

    await service.create('user-1', 'Acadia', ['first', 'first', 'second']);

    expect(inserted.memoryRow?.['coverAssetId']).toBe('first');
  });

  it('handles an empty selection without inserting members', async () => {
    const { db, inserted } = fakeDb();
    const service = new MemoriesService(db as never, {} as PeopleService);

    await service.create('user-1', 'Empty', []);

    expect(inserted.assetRows).toEqual([]);
    expect(inserted.memoryRow?.['coverAssetId']).toBeNull();
  });

  describe('as a photo-less dated entry', () => {
    it('stores the given date, precision, location and description with no members', async () => {
      const { db, inserted } = fakeDb();
      const service = new MemoriesService(db as never, {} as PeopleService);

      await service.create('user-1', 'Quiet day', [], {
        startAt: '2025-03-04T12:00:00.000Z',
        endAt: '2025-03-05T12:00:00.000Z',
        datePrecision: 'day',
        locationLabel: 'Home',
        description: 'A note',
      });

      expect(inserted.memoryRow).toMatchObject({
        title: 'Quiet day',
        startAt: new Date('2025-03-04T12:00:00.000Z'),
        endAt: new Date('2025-03-05T12:00:00.000Z'),
        datePrecision: 'day',
        locationLabel: 'Home',
        description: 'A note',
        coverAssetId: null,
      });
      expect(inserted.assetRows).toEqual([]);
      expect(inserted.journalRow).toBeUndefined();
      expect(inserted.insertCount).toBe(1);
    });

    it('ends on the start date when no end is given', async () => {
      const { db, inserted } = fakeDb();
      const service = new MemoriesService(db as never, {} as PeopleService);

      await service.create('user-1', 'One day', [], { startAt: '2025-03-04T12:00:00.000Z' });

      expect(inserted.memoryRow?.['endAt']).toEqual(new Date('2025-03-04T12:00:00.000Z'));
    });

    it('rejects an end before the start', async () => {
      const { db, inserted } = fakeDb();
      const service = new MemoriesService(db as never, {} as PeopleService);

      await expect(
        service.create('user-1', 'Backwards', [], {
          startAt: '2025-03-05T12:00:00.000Z',
          endAt: '2025-03-04T12:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(inserted.memoryRow).toBeUndefined();
    });

    it("writes the caller's journal entry alongside the memory", async () => {
      const { db, inserted } = fakeDb();
      const service = new MemoriesService(db as never, {} as PeopleService);

      await service.create('user-1', 'Diary', [], {
        startAt: '2025-03-04T12:00:00.000Z',
        journal: 'Dear diary',
      });

      expect(inserted.journalRow).toMatchObject({
        authorUserId: 'user-1',
        bodyMd: 'Dear diary',
        memoryId: inserted.memoryRow?.['id'],
      });
    });

    it('skips a blank journal', async () => {
      const { db, inserted } = fakeDb();
      const service = new MemoriesService(db as never, {} as PeopleService);

      await service.create('user-1', 'Diary', [], { journal: '   ' });

      expect(inserted.journalRow).toBeUndefined();
    });
  });

  it('still spans the photos when no date is given', async () => {
    const { db, inserted } = fakeDb();
    const service = new MemoriesService(db as never, {} as PeopleService);

    await service.create('user-1', 'Photos', ['a'], {});

    expect(inserted.memoryRow?.['startAt']).toBeInstanceOf(Date);
    expect(inserted.assetRows.map((row) => row.assetId)).toEqual(['a']);
  });
});
