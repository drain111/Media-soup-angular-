import { parseNonNegativeInt } from './utils.js';

/** Shared Redis session lifetime (8h), so both apps agree on key TTLs. */
export const REDIS_SESSION_TTL_SECONDS = 8 * 60 * 60;

/**
 * Optional Redis key prefix from `REDIS_NAMESPACE` (empty string when unset),
 * e.g. `myapp:` so two deployments in one Redis don't collide.
 */
export function getRedisNamespace(env: Record<string, string | undefined> = process.env): string {
  return env['REDIS_NAMESPACE'] ? `${env['REDIS_NAMESPACE']}:` : '';
}

/**
 * The full ioredis connection config both apps use.
 *
 * Previously each app copied these env reads (host/port/db/password) and the
 * two drift-prone retry settings; one shared shape keeps them in lockstep.
 */
export function getRedisConfig(env: Record<string, string | undefined> = process.env) {
  return {
    host: env['REDIS_HOST'] || 'localhost',
    port: parseNonNegativeInt(env['REDIS_PORT'], 6379),
    db: parseNonNegativeInt(env['REDIS_DB'], 0),
    password: env['REDIS_PASSWORD'] || undefined,
    maxRetriesPerRequest: parseNonNegativeInt(env['REDIS_MAX_RETRIES'], 3),
    retryStrategy: (times: number) => Math.min(times * 200, 2000),
  };
}
