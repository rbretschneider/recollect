import {
  ConflictException,
  Controller,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '../auth/decorators/public.decorator';
import { LibraryService } from './library.service';
import { ScanNotificationGuard } from './scan-notification.guard';

@Controller('library')
export class ScanNotificationController {
  constructor(private readonly library: LibraryService) {}

  @Post('roots/:id/scan-notification')
  @Public()
  @UseGuards(ScanNotificationGuard)
  @HttpCode(202)
  async notify(
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ accepted: true }> {
    if ((await this.library.requestNotifiedScan(id)) === 'busy') {
      response.setHeader('Retry-After', '30');
      throw new ConflictException({
        code: 'SCAN_BUSY',
        message: 'Scan is running. Retry after it finishes.',
      });
    }
    return { accepted: true };
  }
}
