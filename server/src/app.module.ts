import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AuthController } from './controllers/auth/auth.controller.js';
import { SessionController } from './controllers/session/session.controller.js';
import { RoomController } from './controllers/room/room.controller.js';
import { AUTH_PROVIDERS } from './domain/auth-provider.js';
import { AuthService } from './services/auth.service.js';
import { SessionService } from './services/session.service.js';
import { RedisSessionStore } from './services/redis-store.service.js';
import { createAuthProviders } from './strategies/auth-providers.factory.js';

/**
 * Rate limiting is the first line of defence against unauthenticated abuse:
 * before a login exists, ANY ip can hammer the auth + room endpoints, so cap
 * per-IP request rates here rather than at the app layer.
 *
 * The guard keys each route by `sha256(class-method-name-ip)`, so one IP's
 * hammering of /api/auth never inflates the budget of /api/rooms, and every
 * route gets its own per-IP window. `limit` + `ttl` (milliseconds) form a
 * sliding window: up to `limit` requests are allowed, each hit is valid for
 * `ttl` — so a burst faster than the window is refused with a 429 + Retry-After.
 *
 * `ThrottlerGuard` is registered as the global `APP_GUARD` so it runs BEFORE
 * `SessionGuard` on every route: anonymous requests are rejected with a cheap
 * 429 before they ever reach a DB/RPC call. `ThrottlerModule` is `@Global()`,
 * so its options + in-process storage are available to the guard app-wide.
 *
 * Per-route `@Throttle` overrides the baseline below where an endpoint deserves
 * a tighter budget (see AuthController + RoomController).
 *
 * Storage is in-process (the module default): the server is a single instance
 * behind one load balancer, and Redis-backed storage is opt-in. If the server
 * ever scales horizontally, swap this for a shared `ThrottlerStorage` so the
 * counters are no longer per-process.
 */
@Module({
  imports: [ThrottlerModule.forRoot([{ limit: 30, ttl: 60_000 }])],
  controllers: [AuthController, SessionController, RoomController],
  providers: [
    AuthService,
    SessionService,
    RedisSessionStore,
    { provide: AUTH_PROVIDERS, useFactory: () => createAuthProviders() },
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
