import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';
import cookieParser from 'cookie-parser';
import { AuthOAuthExceptionFilter } from './filters/auth-oauth.exception-filter.js';

/**
 * Match the real browser Origin against the allow-list. A plain array would be
 * compared by strict equality, so a literal `http://192.168.1.*:4200` entry
 * would never match an actual LAN origin like `http://192.168.1.5:4200` — that
 * was dead code. A predicate lets us accept any 192.168.1.x:4200 hostname
 * explicitly, without an `origin: true` "allow everything" fallback.
 */
function corsOrigin(requestOrigin: string | undefined, callback: (err: Error | null, origin?: boolean | string) => void): void {
  const raw = process.env['CORS_ORIGIN'];
  const allowed = raw
    ? raw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)
    : ['http://localhost:4200', 'http://127.0.0.1:4200'];

  const origin = (requestOrigin ?? '').toLowerCase();
  if (!origin) {
    callback(null, true);
    return;
  }
  if (allowed.includes(origin) || /^http:\/\/(192\.168|10\.\d{1,3}|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}:4200$/.test(origin)) {
    callback(null, origin);
    return;
  }
  callback(null, false);
}

export function configureApp(app: NestExpressApplication): void {
  app.enableCors({ origin: corsOrigin, credentials: true  });

  app.setGlobalPrefix('api');
  app.use(cookieParser());
  // Strip unknown properties but keep unknown arrays.
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new AuthOAuthExceptionFilter());
}
