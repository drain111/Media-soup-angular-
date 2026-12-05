import { Injectable } from '@nestjs/common';
import { RedisRoomStore } from './redis-room-store.service.js';
import { getRedisNamespace, REDIS_SESSION_TTL_SECONDS } from '@mediasoup/shared';

const NAMESPACE = getRedisNamespace();
const ROOM_HASH_PREFIX = `${NAMESPACE}room:`;
const LOCKS_KEY_PREFIX = `${NAMESPACE}room:`;
const LOCKS_SUFFIX = ':locks';

export type LockKind = 'mic' | 'cam' | 'screen';

/**
 * HARD-lock store for admin moderation. One hash per room:
 *   {ns}room:{code}:locks
 *     field: {loginKey}  value: JSON array of locked kinds
 *
 * The hash inherits the room hash's remaining TTL on every write, so locks
 * live exactly as long as the room they moderate.
 *
 * The room code is part of the identity everywhere (separate hash per room,
 * loginKey namespaced inside the field) so a lock set in one room can never
 * bleed into another room, even if two rooms share a loginKey or a code is
 * recycled after its TTL.
 */
@Injectable()
export class RoomLocksService {
  constructor(private readonly redis: RedisRoomStore) {}

  private key(code: string): string {
    return `${LOCKS_KEY_PREFIX}${code}${LOCKS_SUFFIX}`;
  }

  private field(code: string, loginKey: string): string {
    return `${code}:${loginKey}`;
  }

  async setLock(code: string, loginKey: string, kind: LockKind): Promise<void> {
    const ttl = await this.redis.ttlSeconds(`${ROOM_HASH_PREFIX}${code}`);
    const field = this.field(code, loginKey);
    const existing = await this.redis.getClient().hget(this.key(code), field);
    let kinds: LockKind[] = [];
    try {
      const parsed = existing ? JSON.parse(existing) : [];
      if (Array.isArray(parsed)) kinds = parsed;
    } catch { /* corrupt field — start fresh */ }
    if (!kinds.includes(kind)) kinds.push(kind);
    await this.redis.getClient().hset(this.key(code), field, JSON.stringify(kinds));
    if (ttl > 0) await this.redis.getClient().expire(this.key(code), ttl);
    else await this.redis.getClient().expire(this.key(code), REDIS_SESSION_TTL_SECONDS);
  }

  async clearLock(code: string, loginKey: string, kind: LockKind): Promise<void> {
    const field = this.field(code, loginKey);
    const existing = await this.redis.getClient().hget(this.key(code), field);
    let kinds: LockKind[] = [];
    try {
      const parsed = existing ? JSON.parse(existing) : [];
      if (Array.isArray(parsed)) kinds = parsed;
    } catch { /* corrupt field — drop it */ }
    const next = kinds.filter((k) => k !== kind);
    if (next.length) await this.redis.getClient().hset(this.key(code), field, JSON.stringify(next));
    else await this.redis.getClient().hdel(this.key(code), field);
  }

  async clearAll(code: string): Promise<void> {
    await this.redis.getClient().del(this.key(code));
  }

  async isLocked(code: string, loginKey: string, kind: LockKind): Promise<boolean> {
    const value = await this.redis.getClient().hget(this.key(code), this.field(code, loginKey));
    return this.kindsOf(value).includes(kind);
  }

  /** All lock fields for a room, unpivoted to `{ loginKey: LockKind[] }`. */
  async listFor(code: string): Promise<Map<string, LockKind[]>> {
    const fields = await this.redis.getClient().hgetall(this.key(code));
    const out = new Map<string, LockKind[]>();
    for (const [field, value] of Object.entries(fields ?? {})) {
      const loginKey = field.startsWith(`${code}:`) ? field.slice(code.length + 1) : null;
      if (!loginKey) continue;
      out.set(loginKey, this.kindsOf(value));
    }
    return out;
  }

  private kindsOf(value: unknown): LockKind[] {
    try {
      const parsed = typeof value === 'string' ? JSON.parse(value) : null;
      return Array.isArray(parsed) ? parsed.filter((k) => k === 'mic' || k === 'cam' || k === 'screen') : [];
    } catch {
      return [];
    }
  }
}