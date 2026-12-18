import { AssetCaptionsService } from './asset-captions.service';
import { CreateAssetCaptionRequestDto } from './dto/create-asset-caption-request.dto';
import { UpdateAssetCaptionRequestDto } from './dto/update-asset-caption-request.dto';
import {
  BadRequestException,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequireGrant } from '../auth/decorators/require-grant.decorator';
import type { UserProfile } from '../users/user.types';
import { JobQueueService } from '../jobs/job-queue.service';
import { REPROCESS_ASSET_JOB } from '../library/handlers/reprocess-asset.handler';
import { AssetArchiveService } from './asset-archive.service';
import { DownloadAssetsRequestDto } from './dto/download-assets-request.dto';
import { AssetMediaStreamer } from './asset-media-streamer';
import { AssetsService, TimelinePage } from './assets.service';
import type { AssetDetail, TimelineAsset } from './assets.service';
import { AssetIdsRequestDto } from './dto/asset-ids-request.dto';
import { SetCapturedAtRequestDto } from './dto/set-captured-at-request.dto';
import { SetTitleRequestDto } from './dto/set-title-request.dto';
import { RotateRequestDto } from './dto/rotate-request.dto';
import { RotateService } from './rotate.service';
import { Body } from '@nestjs/common';
import { randomBytes } from 'crypto';

/** Incompressible bytes for the viewer's speed probe (made once, reused). */
const PROBE_BYTES = randomBytes(2 * 1024 * 1024);

/** Read endpoints for the photo timeline and thumbnails. */
@Controller('assets')
export class AssetsController {
  constructor(
    private readonly assets: AssetsService,
    private readonly media: AssetMediaStreamer,
    private readonly queue: JobQueueService,
    private readonly rotateService: RotateService,
    private readonly captions: AssetCaptionsService,
    private readonly archive: AssetArchiveService,
  ) {}

  /**
   * Speed probe for the video viewer: random (incompressible) bytes, never
   * cached, so the client can time a real end-to-end download and pick
   * original vs low-bandwidth playback. Signed-in users only.
   */
  @Get('net/probe')
  probe(@Query('bytes') bytes: string | undefined, @Res() res: Response): void {
    const wanted = Number(bytes);
    const size = Number.isInteger(wanted) && wanted > 0 ? Math.min(wanted, PROBE_BYTES.length) : 1024 * 1024;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Encoding', 'identity');
    res.end(PROBE_BYTES.subarray(0, size));
  }

  @Get()
  async list(
    @CurrentUser() user: UserProfile,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
    @Query('favorites') favorites?: string,
    /** '1' when the caller renders card view and needs the EXIF/place block. */
    @Query('cards') cards?: string,
    /** 'image' or 'video' narrows the timeline to one kind; absent means both. */
    @Query('type') type?: string,
  ): Promise<TimelinePage> {
    const parsedLimit = limit === undefined ? undefined : Number(limit);
    if (parsedLimit !== undefined && (!Number.isInteger(parsedLimit) || parsedLimit < 1)) {
      throw new BadRequestException('limit must be a positive integer.');
    }
    if (type !== undefined && type !== 'image' && type !== 'video') {
      throw new BadRequestException("type must be 'image' or 'video'.");
    }
    return this.assets.listTimeline(
      cursor,
      parsedLimit,
      user.id,
      favorites === '1',
      cards === '1',
      type,
    );
  }

  /** Batch lookup: one round trip for a whole album/memory viewer list. */
  @Post('items')
  @HttpCode(HttpStatus.OK)
  async items(
    @Body() body: AssetIdsRequestDto,
    @CurrentUser() user: UserProfile,
  ): Promise<{ items: TimelineAsset[] }> {
    return { items: await this.assets.getTimelineItems(body.assetIds, user.id) };
  }

  /** Streams the chosen originals as one ZIP. Read-level access, like the single download. */
  @Post('download.zip')
  @HttpCode(HttpStatus.OK)
  async downloadZip(@Body() body: DownloadAssetsRequestDto, @Res() res: Response): Promise<void> {
    const day = new Date().toISOString().slice(0, 10);
    await this.archive.streamZip(res, `recollect-photos-${day}`, body.assetIds);
  }

  @Get(':id/captions')
  async listCaptions(@Param('id', ParseUUIDPipe) id: string) {
    return { captions: await this.captions.list(id) };
  }

  @RequireGrant('write')
  @Post(':id/captions')
  async createCaption(@Param('id', ParseUUIDPipe) id: string, @Body() body: CreateAssetCaptionRequestDto) {
    return { caption: await this.captions.create(id, body) };
  }

  @RequireGrant('write')
  @Patch(':id/captions/:captionId')
  async updateCaption(@Param('id', ParseUUIDPipe) id: string, @Param('captionId', ParseUUIDPipe) captionId: string,
    @Body() body: UpdateAssetCaptionRequestDto) {
    return { caption: await this.captions.update(id, captionId, body) };
  }

  @RequireGrant('write')
  @Delete(':id/captions/:captionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteCaption(@Param('id', ParseUUIDPipe) id: string, @Param('captionId', ParseUUIDPipe) captionId: string) {
    await this.captions.delete(id, captionId);
  }

  @Get(':id/detail')
  async detail(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: UserProfile,
  ): Promise<AssetDetail> {
    return this.assets.getDetail(id, user.id);
  }

  /** Hearts a photo for the signed-in user. Personal — any member may favorite. */
  @Put(':id/favorite')
  @HttpCode(HttpStatus.NO_CONTENT)
  async favorite(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: UserProfile,
  ): Promise<void> {
    await this.assets.setFavorite(user.id, id, true);
  }

  @Delete(':id/favorite')
  @HttpCode(HttpStatus.NO_CONTENT)
  async unfavorite(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: UserProfile,
  ): Promise<void> {
    await this.assets.setFavorite(user.id, id, false);
  }

  /**
   * Turns a photo a quarter turn and persists it before returning — lossless,
   * since only the EXIF orientation tag changes.
   */
  @RequireGrant('write')
  @Post(':id/rotate')
  @HttpCode(HttpStatus.OK)
  async rotate(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: RotateRequestDto,
  ): Promise<{ orientation: number }> {
    return this.rotateService.rotate(id, body.turns);
  }

  /** Correct an item's capture date (write grant). Also rewrites the file's EXIF. */
  @RequireGrant('write')
  @Patch(':id/captured-at')
  @HttpCode(HttpStatus.NO_CONTENT)
  async setCapturedAt(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetCapturedAtRequestDto,
  ): Promise<void> {
    const capturedAt = new Date(body.capturedAt);
    if (Number.isNaN(capturedAt.getTime())) {
      throw new BadRequestException('capturedAt must be a valid date.');
    }
    await this.assets.setCapturedAt(id, capturedAt, body.tzOffsetMin);
  }

  /** Name an item (write grant). Empty clears it. */
  @RequireGrant('write')
  @Patch(':id/title')
  @HttpCode(HttpStatus.NO_CONTENT)
  async setTitle(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: SetTitleRequestDto,
  ): Promise<void> {
    await this.assets.setTitle(id, body.title);
  }

  /** Queues a re-run of metadata + thumbnails for one item (user retry). */
  @RequireGrant('write')
  @Post(':id/reprocess')
  @HttpCode(HttpStatus.ACCEPTED)
  async reprocess(@Param('id', ParseUUIDPipe) id: string): Promise<{ accepted: true }> {
    await this.assets.getDetail(id); // 404 for unknown ids before queueing.
    await this.queue.enqueue(
      REPROCESS_ASSET_JOB,
      { assetId: id },
      { dedupeKey: `${REPROCESS_ASSET_JOB}:${id}`, priority: 20 },
    );
    return { accepted: true };
  }

  /** Downloads the original under a friendly unique name (date, owner, id). */
  @Get(':id/download')
  async download(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response): Promise<void> {
    const file = await this.assets.getOriginalFile(id);
    const name = await this.assets.getDownloadName(id);
    res.download(file.path, name);
  }

  /** Streams the original file. express sendFile handles Range requests for video. */
  @Get(':id/original')
  @Header('Cache-Control', 'private, max-age=31536000, immutable')
  async original(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response): Promise<void> {
    await this.media.streamOriginal(res, id);
  }

  /**
   * Streams a browser-playable rendition: the original when web-safe, a cached
   * H.264 transcode otherwise. 202 while the transcode is still being prepared.
   */
  @Get(':id/playback')
  async playback(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response,
    @Query('q') quality?: string): Promise<void> {
    await this.media.streamPlayback(res, id, quality);
  }

  /** Streams the embedded motion-photo clip (Android/Pixel/Samsung), 404 if none. */
  @Get(':id/motion')
  async motion(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response): Promise<void> {
    await this.media.streamMotion(res, id);
  }

  @Get(':id/thumb/:size')
  @Header('Cache-Control', 'private, max-age=31536000, immutable')
  async thumbnail(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('size', ParseIntPipe) size: number,
    @Res() res: Response,
  ): Promise<void> {
    await this.media.streamThumbnail(res, id, size);
  }
}
