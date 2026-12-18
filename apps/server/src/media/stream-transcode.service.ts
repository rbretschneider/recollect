import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { spawn } from 'child_process';
import type { ChildProcess } from 'child_process';
import ffmpegPath from 'ffmpeg-static';
import { createWriteStream } from 'fs';
import { mkdir, readdir, rename, stat, unlink, utimes } from 'fs/promises';
import { dirname, join, resolve, sep } from 'path';
import type { Response } from 'express';
import { APP_CONFIG } from '../config/app-config';
import type { AppConfig } from '../config/app-config';

/** Longest edge cap is applied to the SHORT side: 720 keeps portrait clips portrait. */
const LOW_SHORT_SIDE_PX = 720;
/** Video bitrate ceiling for the low stream; ~2.5 Mbps survives a 40 Mbps home upload shared by several viewers. */
const LOW_MAX_RATE = '2500k';
const LOW_BUF_SIZE = '5000k';
const LOW_AUDIO_RATE = '96k';

/** Finished cache entries are named after the asset; anything else in the dir is never touched. */
const CACHE_FILE = /^[0-9a-f-]{36}\.mp4$/;
const PART_FILE = /^[0-9a-f-]{36}\.\d+\.part\.mp4$/;
/** A .part left behind by a crash is stale once no live stream could still own it. */
const STALE_PART_MS = 6 * 60 * 60_000;

/** Builds the ffmpeg arguments for a fragmented, play-while-downloading 720p H.264 stream. */
export function lowStreamArgs(sourcePath: string, threads: number): string[] {
  const s = LOW_SHORT_SIDE_PX;
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-threads', String(threads),
    '-i', sourcePath,
    '-map', '0:v:0',
    '-map', '0:a:0?',
    '-map_metadata', '-1',
    // Scale the short side down to 720 (never up), keeping orientation; -2 keeps dims even.
    '-vf', `scale='if(gte(iw,ih),-2,min(${s},iw))':'if(gte(iw,ih),min(${s},ih),-2)'`,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '26',
    '-maxrate', LOW_MAX_RATE,
    '-bufsize', LOW_BUF_SIZE,
    '-pix_fmt', 'yuv420p',
    '-g', '48',
    '-c:a', 'aac',
    '-b:a', LOW_AUDIO_RATE,
    '-ac', '2',
    // Fragmented MP4: playable from the first fragment, no seek back to write a moov.
    '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4',
    'pipe:1',
  ];
}

/**
 * Live low-bandwidth video: transcodes on request to a 720p ~2.5 Mbps stream
 * for viewers on slow links, while LAN viewers keep the untouched original.
 *
 * The first viewer gets bytes as ffmpeg produces them (no waiting for a whole
 * file). The same bytes are teed into a cache file; once ffmpeg finishes the
 * entry becomes a normal, seekable file for later plays. The cache only holds
 * regenerable derivatives of originals and clears its oldest entries past
 * STREAM_CACHE_MAX_GB. Originals are never read for writing or touched.
 */
@Injectable()
export class StreamTranscodeService implements OnModuleInit {
  private readonly logger = new Logger(StreamTranscodeService.name);
  private readonly cacheDir: string;
  private readonly live = new Set<ChildProcess>();
  /** Assets currently being written to cache (only one writer per asset). */
  private readonly writing = new Set<string>();

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    this.cacheDir = resolve(join(config.appDataDir, 'stream-cache'));
  }

  async onModuleInit(): Promise<void> {
    // Sweep .part files a crash left behind; fire-and-forget, never gates boot.
    void this.sweepStaleParts().catch((error: unknown) =>
      this.logger.warn(`Stream cache sweep skipped: ${String(error)}`),
    );
  }

  /** Where a finished low stream for this asset lives. */
  cachedPathFor(assetId: string): string {
    return join(this.cacheDir, assetId.slice(0, 2), `${assetId}.mp4`);
  }

  /** The finished low stream if cached (refreshing its age so it is kept), else null. */
  async getCached(assetId: string): Promise<string | null> {
    const path = this.cachedPathFor(assetId);
    try {
      await stat(path);
      const now = new Date();
      await utimes(path, now, now).catch(() => undefined);
      return path;
    } catch {
      return null;
    }
  }

  /** True when a new live stream may start (otherwise the caller serves the original). */
  hasCapacity(): boolean {
    return Boolean(ffmpegPath) && this.live.size < this.config.streamMaxJobs;
  }

  /**
   * Transcodes `sourcePath` live into `res`. Resolves when the response ends.
   * A viewer who leaves (swipes on, closes) kills ffmpeg straight away.
   */
  async streamLive(res: Response, assetId: string, sourcePath: string): Promise<void> {
    if (!ffmpegPath) {
      throw new Error('ffmpeg binary is not available on this platform.');
    }
    const finalPath = this.cachedPathFor(assetId);
    // Only one request writes the cache entry; a parallel one just streams.
    const writeCache = !this.writing.has(assetId);
    const partPath = writeCache
      ? join(dirname(finalPath), `${assetId}.${Date.now()}.part.mp4`)
      : null;
    if (writeCache) {
      this.writing.add(assetId);
      await mkdir(dirname(finalPath), { recursive: true });
    }

    const proc = spawn(ffmpegPath, lowStreamArgs(sourcePath, this.config.streamThreads), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.live.add(proc);
    let stderr = '';
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });

    res.status(200);
    res.setHeader('Content-Type', 'video/mp4');
    // A growing stream: no length, no ranges, never cached by the browser.
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-Ranges', 'none');
    res.setHeader('X-Recollect-Stream', 'low-live');

    const cacheOut = partPath ? createWriteStream(partPath) : null;
    let cacheOk = cacheOut !== null;
    cacheOut?.on('error', () => {
      cacheOk = false;
    });

    proc.stdout?.on('data', (chunk: Buffer) => {
      if (cacheOut && cacheOk) cacheOut.write(chunk);
      if (!res.write(chunk)) {
        proc.stdout?.pause();
        res.once('drain', () => proc.stdout?.resume());
      }
    });

    let viewerLeft = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        viewerLeft = true;
        proc.kill('SIGKILL');
      }
    });

    const code = await new Promise<number | null>((done) => {
      proc.on('close', (exitCode) => done(exitCode));
      proc.on('error', () => done(-1));
    });
    this.live.delete(proc);
    if (!res.writableEnded) res.end();

    if (cacheOut && partPath) {
      await new Promise<void>((done) => cacheOut.end(() => done()));
      const complete = code === 0 && !viewerLeft && cacheOk;
      if (complete) {
        try {
          await rename(partPath, finalPath);
          void this.enforceCap().catch((error: unknown) =>
            this.logger.warn(`Stream cache trim skipped: ${String(error)}`),
          );
        } catch (error) {
          this.logger.warn(`Could not cache low stream for ${assetId}: ${String(error)}`);
          await this.removeOwnPart(partPath);
        }
      } else {
        // Our own incomplete temp file: nothing anyone could want back.
        await this.removeOwnPart(partPath);
      }
      this.writing.delete(assetId);
    }
    if (code !== 0 && !viewerLeft) {
      this.logger.warn(`Low stream for ${assetId} ended with code ${code}: ${stderr.trim().slice(0, 500)}`);
    }
  }

  /** Deletes oldest finished cache entries until the cache is under its cap. */
  async enforceCap(): Promise<void> {
    const capBytes = this.config.streamCacheMaxGb * 1024 ** 3;
    const entries = await this.listCacheFiles(CACHE_FILE);
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (total <= capBytes) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total <= capBytes) break;
      // Regenerable derivative of an original that stays on the NAS.
      await unlink(entry.path).catch(() => undefined);
      total -= entry.size;
    }
  }

  private async sweepStaleParts(): Promise<void> {
    const now = Date.now();
    for (const entry of await this.listCacheFiles(PART_FILE)) {
      if (now - entry.mtimeMs > STALE_PART_MS) {
        await this.removeOwnPart(entry.path);
      }
    }
  }

  private async removeOwnPart(path: string): Promise<void> {
    const name = path.split(sep).pop() ?? '';
    if (this.isInsideCache(path) && PART_FILE.test(name)) {
      await unlink(path).catch(() => undefined);
    }
  }

  private isInsideCache(path: string): boolean {
    return resolve(path).startsWith(this.cacheDir + sep);
  }

  /** Files directly in the cache's two-character shard dirs whose names match `pattern`. */
  private async listCacheFiles(
    pattern: RegExp,
  ): Promise<{ path: string; size: number; mtimeMs: number }[]> {
    let shards: string[];
    try {
      shards = await readdir(this.cacheDir);
    } catch {
      return [];
    }
    const out: { path: string; size: number; mtimeMs: number }[] = [];
    for (const shard of shards) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue;
      const dir = join(this.cacheDir, shard);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!pattern.test(name)) continue;
        const path = join(dir, name);
        if (!this.isInsideCache(path)) continue;
        try {
          const info = await stat(path);
          if (info.isFile()) out.push({ path, size: info.size, mtimeMs: info.mtimeMs });
        } catch {
          // Vanished between readdir and stat; skip it.
        }
      }
    }
    return out;
  }
}
