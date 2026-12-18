import { AssetCaptionsService, type AssetCaption } from './asset-captions.service';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, desc, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { access, stat } from 'fs/promises';
import { join, resolve } from 'path';
import { DATABASE } from '../database/database.module';
import type { Database } from '../database/database.module';
import {
  asset,
  assetFile,
  deviceOwner,
  favorite,
  geocodeCache,
  guestUpload,
  libraryRoot,
  person,
} from '../database/schema';
import { JobQueueService } from '../jobs/job-queue.service';
import { toCapturedDay } from '../media/captured-day';
import { MetadataExtractorService } from '../media/metadata-extractor.service';
import { MotionPhotoService } from '../media/motion-photo.service';
import { ThumbnailSize, ThumbnailStore } from '../media/thumbnail-store';
import { isWebSafeVideoCodec, TranscodeService } from '../media/transcode.service';
import { decodeTimelineCursor, encodeTimelineCursor } from './timeline-cursor';

/** Job type: create an H.264 playback rendition for one asset. */
export const TRANSCODE_PLAYBACK_JOB = 'transcode_playback';

/** Job type: write a corrected capture date into the original file's metadata. */
export const REWRITE_CAPTURE_DATE_JOB = 'rewrite_capture_date';

/** How a video should reach the browser. */
export type PlaybackResolution =
  | { kind: 'file'; path: string; mime: string }
  | { kind: 'preparing' };

/** A timeline item as exposed to the API (grid rendering needs only this). */
export interface TimelineAsset {
  id: string;
  mediaType: 'image' | 'video';
  capturedAt: string;
  capturedDay: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  hasThumbnail: boolean;
  /** Bumped on every edit; used to bust the immutable thumbnail cache. */
  updatedAt: string;
  /** The file is unplayable/undisplayable — incomplete or corrupt on disk. */
  damaged?: boolean;
  /** A still that carries an embedded motion clip (playable on hold). */
  motionPhoto?: boolean;
  /** Whether the requesting user has hearted this photo. */
  isFavorite: boolean;
  mime: string;
  // Card-view metadata (PhotoPrism-style details under each photo). Optional
  // because only the main timeline renders cards: the lists that back albums,
  // memories and the viewer omit these keys entirely rather than sending a
  // dozen nulls per item to a client that will never read them.
  cameraMake?: string | null;
  cameraModel?: string | null;
  lensModel?: string | null;
  iso?: number | null;
  exposureTime?: string | null;
  fNumber?: number | null;
  focalLength35?: number | null;
  /** Who took it, per the camera→owner mapping in Settings. */
  takenBy?: string | null;
  fileName?: string | null;
  /** Folder holding the file, relative to its library root. */
  folder?: string | null;
  sizeBytes?: number | null;
  /** Reverse-geocoded place, e.g. "Topsham, Maine, United States". */
  place?: string | null;
}

/** One page of the photo timeline. */
export interface TimelinePage {
  items: TimelineAsset[];
  nextCursor: string | null;
}

/** Full detail for a single asset (viewer info sheet). */
export interface AssetDetail {
  captions: AssetCaption[];
  id: string;
  /** Bumped on every edit; busts the immutable thumbnail cache. */
  updatedAt: string;
  /** Where the capture date came from: exif | filename | file_mtime | user. */
  capturedAtSource: string;
  /** A person's name for this item, if any. */
  title: string | null;
  mediaType: 'image' | 'video';
  mime: string;
  capturedAt: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  cameraMake: string | null;
  cameraModel: string | null;
  lensModel: string | null;
  /** Who took it, per the camera→owner mapping in Settings. */
  takenBy: string | null;
  /** The mapped person's id, so "Taken by" can link to their page. */
  takenByPersonId: string | null;
  /** Name a guest gave when uploading this through a contribution link. */
  uploadedByGuest: string | null;
  /** True for 360° equirectangular panoramas (GPano metadata or filename). */
  isPhotosphere: boolean;
  /** True when a motion-photo clip was extracted and can be played on hold. */
  motionPhoto: boolean;
  gpsLat: number | null;
  gpsLon: number | null;
  relPath: string | null;
  /** Library root the file lives in — lets the UI link into the folders view. */
  rootId: string | null;
  sizeBytes: number | null;
  hasThumbnail: boolean;
  /** Whether the requesting user has hearted this photo. */
  isFavorite: boolean;
  /** Per-stage failure reasons, e.g. { thumbs: "unsupported format" }. */
  stageErrors: Record<string, string> | null;
}

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;

/** Read side of the photo library: timeline pages and thumbnail lookup. */
@Injectable()
export class AssetsService {
  constructor(
    @Inject(DATABASE) private readonly db: Database,
    private readonly thumbnailStore: ThumbnailStore,
    private readonly transcode: TranscodeService,
    private readonly extractor: MetadataExtractorService,
    private readonly queue: JobQueueService,
    private readonly motion: MotionPhotoService,
    private readonly captions: AssetCaptionsService,
  ) {}

  async listTimeline(
    cursorToken: string | undefined,
    limit: number | undefined,
    userId: string,
    favoritesOnly = false,
    /**
     * Card view puts EXIF, place and filename under every photo; the mosaic and
     * large grids show none of it. Measured on the live library, that block is
     * 72% of the page (47kB vs 27kB per 100 items) plus a geocode join, a file
     * lookup and a device-owner lookup - all of it discarded by the default
     * view. So it is fetched only when something is going to render it.
     */
    includeCardDetail = false,
    /** Photos-only or videos-only; undefined is the mixed timeline. */
    mediaType?: 'image' | 'video',
  ): Promise<TimelinePage> {
    const pageSize = Math.min(limit ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
    const cursor = cursorToken ? decodeTimelineCursor(cursorToken) : null;
    const cursorFilter = cursor
      ? or(
          lt(asset.capturedAt, cursor.capturedAt),
          and(eq(asset.capturedAt, cursor.capturedAt), lt(asset.id, cursor.id)),
        )
      : sql`true`;
    const rows = await this.db
      .select({
        id: asset.id,
        mediaType: asset.mediaType,
        capturedAt: asset.capturedAt,
        capturedDay: asset.capturedDay,
        width: asset.width,
        height: asset.height,
        durationMs: asset.durationMs,
        motionPhoto: asset.motionPhoto,
        stageThumbsAt: asset.stageThumbsAt,
        updatedAt: asset.updatedAt,
        stageErrors: asset.stageErrors,
        favoritedAt: favorite.createdAt,
        mime: asset.mime,
        cameraMake: asset.cameraMake,
        cameraModel: asset.cameraModel,
        lensModel: asset.lensModel,
        iso: asset.iso,
        exposureTime: asset.exposureTime,
        fNumber: asset.fNumber,
        focalLength35: asset.focalLength35,
        place: geocodeCache.label,
      })
      .from(asset)
      .leftJoin(favorite, and(eq(favorite.assetId, asset.id), eq(favorite.userId, userId)))
      .leftJoin(geocodeCache, eq(geocodeCache.cellKey, asset.geocodeCellKey))
      .where(
        and(
          eq(asset.status, 'active'),
          cursorFilter,
          favoritesOnly ? sql`${favorite.userId} is not null` : sql`true`,
          mediaType ? eq(asset.mediaType, mediaType) : sql`true`,
        ),
      )
      .orderBy(desc(asset.capturedAt), desc(asset.id))
      .limit(pageSize + 1);

    const hasMore = rows.length > pageSize;
    const items = rows.slice(0, pageSize);
    const last = items[items.length - 1];
    const [fileByAsset, ownerByDevice] = includeCardDetail
      ? await Promise.all([this.loadFilesFor(items.map((row) => row.id)), this.loadDeviceOwners()])
      : [new Map<string, { relPath: string; sizeBytes: number | null }>(), new Map<string, string>()];
    return {
      items: items.map((row) => {
        const file = fileByAsset.get(row.id);
        const segments = file?.relPath.split('/') ?? [];
        return {
          id: row.id,
          mediaType: row.mediaType as 'image' | 'video',
          capturedAt: row.capturedAt.toISOString(),
          capturedDay: row.capturedDay,
          width: row.width,
          height: row.height,
          durationMs: row.durationMs,
          hasThumbnail: row.stageThumbsAt !== null,
          updatedAt: row.updatedAt.toISOString(),
          damaged: (row.stageErrors as Record<string, string> | null)?.['playback'] != null,
          motionPhoto: row.motionPhoto,
          isFavorite: row.favoritedAt !== null,
          mime: row.mime,
          ...(includeCardDetail
            ? {
                cameraMake: row.cameraMake,
                cameraModel: row.cameraModel,
                lensModel: row.lensModel,
                iso: row.iso,
                exposureTime: row.exposureTime,
                fNumber: row.fNumber,
                focalLength35: row.focalLength35,
                place: row.place,
                takenBy:
                  row.cameraMake !== null || row.cameraModel !== null
                    ? (ownerByDevice.get(`${row.cameraMake ?? ''} ${row.cameraModel ?? ''}`) ?? null)
                    : null,
                fileName: segments.at(-1) ?? null,
                folder: segments.length > 1 ? segments.slice(0, -1).join('/') : null,
                sizeBytes: file?.sizeBytes ?? null,
              }
            : {}),
        };
      }),
      nextCursor:
        hasMore && last ? encodeTimelineCursor({ capturedAt: last.capturedAt, id: last.id }) : null,
    };
  }

  /** One present file per asset (a duplicated photo has several; any one will do). */
  private async loadFilesFor(
    assetIds: string[],
  ): Promise<Map<string, { relPath: string; sizeBytes: number | null }>> {
    if (assetIds.length === 0) {
      return new Map();
    }
    const files = await this.db
      .selectDistinctOn([assetFile.assetId], {
        assetId: assetFile.assetId,
        relPath: assetFile.relPath,
        sizeBytes: assetFile.sizeBytes,
      })
      .from(assetFile)
      .where(and(inArray(assetFile.assetId, assetIds), eq(assetFile.state, 'present')));
    return new Map(
      files.map((file) => [file.assetId, { relPath: file.relPath, sizeBytes: file.sizeBytes }]),
    );
  }

  /** Camera→owner names keyed by "make model" (small table; loaded whole). */
  private async loadDeviceOwners(): Promise<Map<string, string>> {
    const owners = await this.db
      .select({
        cameraMake: deviceOwner.cameraMake,
        cameraModel: deviceOwner.cameraModel,
        name: person.name,
      })
      .from(deviceOwner)
      .innerJoin(person, eq(person.id, deviceOwner.personId));
    return new Map(
      owners
        .filter((owner): owner is typeof owner & { name: string } => owner.name !== null)
        .map((owner) => [`${owner.cameraMake} ${owner.cameraModel}`, owner.name]),
    );
  }

  /** Detail for one asset: metadata plus camera info for the viewer's info sheet. */
  /** GPano equirectangular metadata, or the Pixel .PHOTOSPHERE. filename. */
  private async isPhotosphere(assetId: string, relPath: string | null): Promise<boolean> {
    if (relPath !== null && /photosphere/i.test(relPath)) {
      return true;
    }
    const result = await this.db.execute<{ ok: number }>(sql`
      select 1 as ok from asset_metadata
      where asset_id = ${assetId}
        and (
          raw->>'ProjectionType' = 'equirectangular'
          or lower(coalesce(raw->>'UsePanoramaViewer', '')) = 'true'
        )
      limit 1
    `);
    return result.rows.length > 0;
  }

  async getDetail(assetId: string, userId?: string): Promise<AssetDetail> {
    // Independent lookups run together — one round-trip time, not three.
    const [[row], [heart], [file]] = await Promise.all([
      this.db.select().from(asset).where(eq(asset.id, assetId)).limit(1),
      userId
        ? this.db
            .select({ assetId: favorite.assetId })
            .from(favorite)
            .where(and(eq(favorite.assetId, assetId), eq(favorite.userId, userId)))
            .limit(1)
        : Promise.resolve([]),
      this.db
        .select({
          relPath: assetFile.relPath,
          rootId: assetFile.rootId,
          sizeBytes: assetFile.sizeBytes,
        })
        .from(assetFile)
        .where(and(eq(assetFile.assetId, assetId), eq(assetFile.state, 'present')))
        .limit(1),
    ]);
    if (!row) {
      throw new NotFoundException('That photo does not exist.');
    }
    // A guest upload records the name the contributor typed — surface it so the
    // household knows who added a photo that no camera-owner mapping covers.
    const [guest] = await this.db
      .select({ uploaderName: guestUpload.uploaderName })
      .from(guestUpload)
      .where(and(eq(guestUpload.assetId, assetId), eq(guestUpload.status, 'approved')))
      .limit(1);
    const [owner] =
      row.cameraMake !== null || row.cameraModel !== null
        ? await this.db
            .select({ ownerName: person.name, ownerPersonId: person.id })
            .from(deviceOwner)
            .innerJoin(person, eq(person.id, deviceOwner.personId))
            .where(
              and(
                eq(deviceOwner.cameraMake, row.cameraMake ?? ''),
                eq(deviceOwner.cameraModel, row.cameraModel ?? ''),
              ),
            )
            .limit(1)
        : [];
    return {
      captions: row.mediaType === 'image' ? await this.captions.list(assetId) : [],
      id: row.id,
      mediaType: row.mediaType as 'image' | 'video',
      mime: row.mime,
      capturedAt: row.capturedAt.toISOString(),
      capturedAtSource: row.capturedAtSource,
      title: row.title,
      width: row.width,
      height: row.height,
      durationMs: row.durationMs,
      cameraMake: row.cameraMake,
      cameraModel: row.cameraModel,
      lensModel: row.lensModel,
      takenBy: owner?.ownerName ?? null,
      takenByPersonId: owner?.ownerPersonId ?? null,
      uploadedByGuest: guest?.uploaderName ?? null,
      isPhotosphere: await this.isPhotosphere(assetId, file?.relPath ?? null),
      motionPhoto: row.mediaType === 'image' && (await this.motion.hasMotion(assetId)),
      gpsLat: row.gpsLat,
      gpsLon: row.gpsLon,
      relPath: file?.relPath ?? null,
      rootId: file?.rootId ?? null,
      sizeBytes: file?.sizeBytes ?? null,
      hasThumbnail: row.stageThumbsAt !== null,
          updatedAt: row.updatedAt.toISOString(),
      isFavorite: heart !== undefined,
      stageErrors: row.stageErrors as Record<string, string> | null,
    };
  }

  /** Timeline-shaped rows for an explicit id set (album/memory viewers). */
  async getTimelineItems(assetIds: string[], userId: string): Promise<TimelineAsset[]> {
    if (assetIds.length === 0) {
      return [];
    }
    const rows = await this.db
      .select({
        id: asset.id,
        mediaType: asset.mediaType,
        capturedAt: asset.capturedAt,
        capturedDay: asset.capturedDay,
        width: asset.width,
        height: asset.height,
        durationMs: asset.durationMs,
        motionPhoto: asset.motionPhoto,
        stageThumbsAt: asset.stageThumbsAt,
        updatedAt: asset.updatedAt,
        stageErrors: asset.stageErrors,
        favoritedAt: favorite.createdAt,
        mime: asset.mime,
      })
      .from(asset)
      .leftJoin(favorite, and(eq(favorite.assetId, asset.id), eq(favorite.userId, userId)))
      .where(inArray(asset.id, assetIds));
    const byId = new Map(rows.map((row) => [row.id, row]));
    // Preserve the caller's ordering (album sort order, memory order).
    return assetIds.flatMap((id) => {
      const row = byId.get(id);
      if (!row) {
        return [];
      }
      return [
        {
          id: row.id,
          mediaType: row.mediaType as 'image' | 'video',
          capturedAt: row.capturedAt.toISOString(),
          capturedDay: row.capturedDay,
          width: row.width,
          height: row.height,
          durationMs: row.durationMs,
          hasThumbnail: row.stageThumbsAt !== null,
          updatedAt: row.updatedAt.toISOString(),
          damaged: (row.stageErrors as Record<string, string> | null)?.['playback'] != null,
          motionPhoto: row.motionPhoto,
          isFavorite: row.favoritedAt !== null,
          mime: row.mime,
          // The card-view metadata (camera, exposure, place, ...) is deliberately
          // absent rather than null: these lists feed albums, memories and the
          // viewer, none of which render it, and a dozen null keys per item is
          // payload every one of them would pay for on a slow connection.
        },
      ];
    });
  }

  /** Hearts or un-hearts a photo for one user (personal, never shared). */
  async setFavorite(userId: string, assetId: string, on: boolean): Promise<void> {
    const [exists] = await this.db
      .select({ id: asset.id })
      .from(asset)
      .where(eq(asset.id, assetId))
      .limit(1);
    if (!exists) {
      throw new NotFoundException('That photo does not exist.');
    }
    if (on) {
      await this.db
        .insert(favorite)
        .values({ userId, assetId })
        .onConflictDoNothing({ target: [favorite.userId, favorite.assetId] });
      return;
    }
    await this.db
      .delete(favorite)
      .where(and(eq(favorite.userId, userId), eq(favorite.assetId, assetId)));
  }

  /**
   * A human-friendly, unique download name: capture date/time, who took it
   * (camera→owner mapping), and a short id for uniqueness. When ML tagging
   * lands, tags join this same name.
   */
  async getDownloadName(assetId: string): Promise<string> {
    const [row] = await this.db
      .select({
        capturedAt: asset.capturedAt,
        cameraMake: asset.cameraMake,
        cameraModel: asset.cameraModel,
        relPath: assetFile.relPath,
      })
      .from(asset)
      .leftJoin(
        assetFile,
        and(eq(assetFile.assetId, asset.id), eq(assetFile.state, 'present')),
      )
      .where(eq(asset.id, assetId))
      .limit(1);
    if (!row) {
      throw new NotFoundException('That photo does not exist.');
    }
    const owners = await this.loadDeviceOwners();
    const takenBy =
      row.cameraMake !== null || row.cameraModel !== null
        ? owners.get(`${row.cameraMake ?? ''} ${row.cameraModel ?? ''}`)
        : undefined;
    const stamp = row.capturedAt
      .toISOString()
      .slice(0, 16)
      .replace('T', '_')
      .replace(':', '');
    const extension = row.relPath?.match(/\.[A-Za-z0-9]+$/)?.[0]?.toLowerCase() ?? '';
    const ownerPart = takenBy ? `_${takenBy.replace(/[^\p{L}\p{N}]+/gu, '-')}` : '';
    return `${stamp}${ownerPart}_${assetId.slice(0, 6)}${extension}`;
  }

  /** Absolute path + mime of the original file, for streaming to the viewer. */
  async getOriginalFile(assetId: string): Promise<{ path: string; mime: string }> {
    const [row] = await this.db
      .select({
        mime: asset.mime,
        relPath: assetFile.relPath,
        rootPath: libraryRoot.path,
      })
      .from(asset)
      .innerJoin(
        assetFile,
        and(eq(assetFile.assetId, asset.id), eq(assetFile.state, 'present')),
      )
      .innerJoin(libraryRoot, eq(libraryRoot.id, assetFile.rootId))
      .where(eq(asset.id, assetId))
      .limit(1);
    if (!row) {
      throw new NotFoundException('The original file is not available.');
    }
    return { path: resolve(join(row.rootPath, row.relPath)), mime: row.mime };
  }

  /**
   * Correct an asset's capture date. The DB is updated immediately as a
   * user-authoritative value (so it survives reprocessing and shows at once),
   * and a background job writes the date into the original file's metadata so
   * the correction is permanent on disk too.
   */
  async setCapturedAt(assetId: string, capturedAt: Date, tzOffsetMin: number): Promise<void> {
    const [row] = await this.db.select({ id: asset.id }).from(asset).where(eq(asset.id, assetId));
    if (!row) {
      throw new NotFoundException('That item does not exist.');
    }
    await this.db
      .update(asset)
      .set({
        capturedAt,
        capturedTzOffsetMin: tzOffsetMin,
        capturedAtSource: 'user',
        capturedDay: toCapturedDay(capturedAt, tzOffsetMin),
        updatedAt: new Date(),
      })
      .where(eq(asset.id, assetId));
    await this.queue.enqueue(
      REWRITE_CAPTURE_DATE_JOB,
      { assetId, capturedAt: capturedAt.toISOString(), tzOffsetMin },
      { dedupeKey: `${REWRITE_CAPTURE_DATE_JOB}:${assetId}`, priority: 40 },
    );
  }

  /** Name an item; an empty string clears the name. */
  async setTitle(assetId: string, title: string): Promise<void> {
    const [row] = await this.db.select({ id: asset.id }).from(asset).where(eq(asset.id, assetId));
    if (!row) {
      throw new NotFoundException('That item does not exist.');
    }
    await this.db
      .update(asset)
      .set({ title: title.trim() || null, updatedAt: new Date() })
      .where(eq(asset.id, assetId));
  }

  /** Absolute path of the cached motion-photo clip, or 404 if there is none. */
  async getMotionFile(assetId: string): Promise<{ path: string; mime: string }> {
    if (!(await this.motion.hasMotion(assetId))) {
      throw new NotFoundException('This photo has no motion clip.');
    }
    return { path: resolve(this.motion.motionPathFor(assetId)), mime: 'video/mp4' };
  }

  /** The original file of a video (the live low-stream source), or null for non-videos. */
  async getLowStreamSource(assetId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ mediaType: asset.mediaType })
      .from(asset)
      .where(eq(asset.id, assetId))
      .limit(1);
    if (!row || row.mediaType !== 'video') {
      return null;
    }
    return (await this.getOriginalFile(assetId)).path;
  }

  /**
   * Resolves what to stream for playback: the original when the browser can
   * decode it, a cached H.264 rendition otherwise — or 'preparing' while the
   * rendition is being transcoded (queued here at user-facing priority).
   */
  async getPlayback(assetId: string): Promise<PlaybackResolution> {
    const [row] = await this.db
      .select({
        mediaType: asset.mediaType,
        videoCodec: asset.videoCodec,
        stageErrors: asset.stageErrors,
      })
      .from(asset)
      .where(eq(asset.id, assetId))
      .limit(1);
    if (!row) {
      throw new NotFoundException('That item does not exist.');
    }
    const original = await this.getOriginalFile(assetId);
    if (row.mediaType !== 'video') {
      return { kind: 'file', ...original };
    }
    // A file marked unplayable (damaged on disk) streams as-is instead of
    // queueing a transcode that can never succeed ("Preparing…" forever).
    if ((row.stageErrors as Record<string, string> | null)?.['playback']) {
      return { kind: 'file', ...original };
    }
    const codec = row.videoCodec ?? (await this.backfillVideoCodec(assetId, original.path));
    if (isWebSafeVideoCodec(codec)) {
      return { kind: 'file', ...original };
    }
    const renditionPath = resolve(this.transcode.playbackPathFor(assetId));
    if (await this.fileExists(renditionPath)) {
      return { kind: 'file', path: renditionPath, mime: 'video/mp4' };
    }
    await this.queue.enqueue(
      TRANSCODE_PLAYBACK_JOB,
      { assetId },
      { dedupeKey: `${TRANSCODE_PLAYBACK_JOB}:${assetId}`, priority: 20 },
    );
    return { kind: 'preparing' };
  }

  /** Assets ingested before codec extraction existed get it filled in lazily. */
  private async backfillVideoCodec(assetId: string, originalPath: string): Promise<string | null> {
    let codec: string | null = null;
    try {
      const stats = await stat(originalPath);
      const metadata = await this.extractor.extract(
        originalPath,
        { mediaType: 'video', mime: 'video/mp4' },
        stats.mtime,
      );
      codec = metadata.videoCodec;
    } catch {
      return null; // Unknown codec falls through to transcoding, the safe default.
    }
    if (codec) {
      await this.db.update(asset).set({ videoCodec: codec }).where(eq(asset.id, assetId));
    }
    return codec;
  }

  private async fileExists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  }

  /** Returns the absolute on-disk path of a generated thumbnail, verifying it exists. */
  async getThumbnailPath(assetId: string, size: ThumbnailSize): Promise<string> {
    const path = resolve(this.thumbnailStore.pathFor(assetId, size));
    try {
      await access(path);
    } catch {
      throw new NotFoundException('Thumbnail is not available yet.');
    }
    return path;
  }
}
