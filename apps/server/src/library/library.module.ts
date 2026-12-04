import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { ExifBackfillHandler } from './handlers/exif-backfill.handler';
import { IngestFileHandler } from './handlers/ingest-file.handler';
import { ScanRootHandler } from './handlers/scan-root.handler';
import { IngestService } from './ingest.service';
import { ReprocessAssetHandler } from './handlers/reprocess-asset.handler';
import { LibraryController } from './library.controller';
import { LibraryService } from './library.service';
import { ScannerService } from './scanner.service';
import { ScanSchedulerService } from './scan-scheduler.service';
import { ScanNotificationController } from './scan-notification.controller';
import { ScanNotificationGuard } from './scan-notification.guard';

@Module({
  imports: [MediaModule],
  controllers: [LibraryController, ScanNotificationController],
  providers: [
    LibraryService,
    ScanNotificationGuard,
    ScannerService,
    ScanSchedulerService,
    IngestService,
    ScanRootHandler,
    ExifBackfillHandler,
    IngestFileHandler,
    ReprocessAssetHandler,
  ],
  exports: [IngestService, LibraryService],
})
export class LibraryModule {}
