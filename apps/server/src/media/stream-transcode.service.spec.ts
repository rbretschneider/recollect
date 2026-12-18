import { mkdtemp, mkdir, readdir, rm, stat, utimes, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AppConfig } from '../config/app-config';
import { lowStreamArgs, StreamTranscodeService } from './stream-transcode.service';

const ID_A = 'aaaaaaaa-0000-4000-8000-000000000001';
const ID_B = 'aaaaaaaa-0000-4000-8000-000000000002';
const ID_C = 'bbbbbbbb-0000-4000-8000-000000000003';

function serviceFor(dir: string, capGb: number): StreamTranscodeService {
  const config = { appDataDir: dir, streamThreads: 4, streamMaxJobs: 3, streamCacheMaxGb: capGb } as AppConfig;
  return new StreamTranscodeService(config);
}

async function writeEntry(service: StreamTranscodeService, id: string, bytes: number, ageMs: number): Promise<string> {
  const path = service.cachedPathFor(id);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, Buffer.alloc(bytes));
  const when = new Date(Date.now() - ageMs);
  await utimes(path, when, when);
  return path;
}

describe('lowStreamArgs', () => {
  it('produces a capped, fragmented 720p H.264 stream on stdout', () => {
    const args = lowStreamArgs('/library/clip.mp4', 4);
    expect(args).toEqual(expect.arrayContaining(['-c:v', 'libx264', '-maxrate', '2500k', '-f', 'mp4', 'pipe:1']));
    expect(args[args.indexOf('-movflags') + 1]).toContain('frag_keyframe');
    expect(args[args.indexOf('-vf') + 1]).toContain('min(720');
    expect(args[args.indexOf('-i') + 1]).toBe('/library/clip.mp4');
    // Audio is optional so silent clips still stream.
    expect(args).toContain('0:a:0?');
  });
});

describe('StreamTranscodeService cache', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'recollect-stream-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('trims the oldest finished entries until under the cap', async () => {
    const service = serviceFor(dir, 2.5 / 1024); // 2.5 MiB
    const oldest = await writeEntry(service, ID_A, 1024 * 1024, 30_000);
    const middle = await writeEntry(service, ID_B, 1024 * 1024, 20_000);
    const newest = await writeEntry(service, ID_C, 1024 * 1024, 10_000);

    await service.enforceCap();

    await expect(stat(oldest)).rejects.toThrow();
    await expect(stat(middle)).resolves.toBeDefined();
    await expect(stat(newest)).resolves.toBeDefined();
  });

  it('never touches files it did not name', async () => {
    const service = serviceFor(dir, 0.0001);
    const cacheShard = join(dir, 'stream-cache', 'aa');
    await mkdir(cacheShard, { recursive: true });
    await writeFile(join(cacheShard, 'notes.txt'), 'keep me');
    await writeFile(join(dir, 'stream-cache', 'stray.mp4'), Buffer.alloc(4096));

    await service.enforceCap();

    expect(await readdir(cacheShard)).toContain('notes.txt');
    expect(await readdir(join(dir, 'stream-cache'))).toContain('stray.mp4');
  });

  it('a cache hit refreshes the entry age so busy clips are kept', async () => {
    const service = serviceFor(dir, 5);
    const path = await writeEntry(service, ID_A, 10, 60_000);
    const before = (await stat(path)).mtimeMs;

    expect(await service.getCached(ID_A)).toBe(path);
    expect((await stat(path)).mtimeMs).toBeGreaterThan(before);
    expect(await service.getCached(ID_B)).toBeNull();
  });
});
