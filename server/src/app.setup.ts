import { ValidationPipe, Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { AuthOAuthExceptionFilter } from './filters/auth-oauth.exception-filter.js';
import { json } from 'express';

export function configureApp(app: NestExpressApplication): void {
  const origin = process.env['CORS_ORIGIN'];
  const allowedOrigins = origin ? origin.split(',').map((h) => h.trim().toLowerCase()) : ['http://localhost:4200', 'http://192.168.1.14:4200'];
  if (process.env['NODE_ENV'] === 'production' && !origin) {
    allowedOrigins.push('http://192.168.1.*:4200');
  }
  app.enableCors({ origin: allowedOrigins, credentials: true });

  app.setGlobalPrefix('api');
  app.use(cookieParser());
  app.use(json());  
  // Strip unknown properties but keep unknown arrays (class-transformer isn't installed).
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.useGlobalFilters(new AuthOAuthExceptionFilter());
}
