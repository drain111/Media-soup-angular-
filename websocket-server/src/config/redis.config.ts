import { getRedisConfig, getRedisNamespace } from '@mediasoup/shared';

// This module is kept as a re-export shim for any external importers, but the
// canonical source is `@mediasoup/shared`. New code should import directly from
// the shared package.
export const getWsRedisConfig = getRedisConfig;
export const REDIS_NAMESPACE = getRedisNamespace();
