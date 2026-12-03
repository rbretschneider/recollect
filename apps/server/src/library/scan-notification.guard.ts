import {
  CanActivate,
  ExecutionContext,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import type { Request } from 'express';
import { APP_CONFIG } from '../config/app-config';
import type { AppConfig } from '../config/app-config';

@Injectable()
export class ScanNotificationGuard implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    const secret = this.config.scanNotificationToken;
    if (!secret) throw new NotFoundException();
    const request = context.switchToHttp().getRequest<Request>();
    const count = request.rawHeaders.filter(
      (value, index) =>
        index % 2 === 0 && value.toLowerCase() === 'authorization',
    ).length;
    const header = request.headers.authorization;
    const match =
      typeof header === 'string' &&
      /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(header);
    if (count !== 1 || !match || /\s/.test(match[1]))
      throw new UnauthorizedException();
    const digest = (value: string) =>
      createHash('sha256').update(value).digest();
    if (!timingSafeEqual(digest(match[1]), digest(secret)))
      throw new UnauthorizedException();
    return true;
  }
}
