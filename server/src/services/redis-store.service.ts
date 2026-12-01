import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import { AccessCheck, SessionStore } from '../domain/ports.js';
import { getRedisConfig, getRedisNamespace, REDIS_SESSION_TTL_SECONDS } from '@mediasoup/shared';

//TODO let's leave it like this until everythign is implemented. Then we are cheanging into redisom in case I leave this forever getting dust in my github and i want to come back in the future, that phrase above is clearer to understand
const NAMESPACE = getRedisNamespace();
const ROOM_HASH_KEY_PREFIX = `${NAMESPACE}room:`;
const SESSION_INDEX_PREFIX = `${NAMESPACE}session-index:`;
// Atomic code-reservation key (a string, separate from the `room:` hash so an
// existing hash never collides with a `SET`). Claimed with NX so the creation
// path is race-free (see tryCreate).
const ROOM_CLAIM_KEY_PREFIX = `${NAMESPACE}room-claim:`;

@Injectable()
export class RedisSessionStore implements SessionStore, OnModuleInit, OnModuleDestroy {
  private client!: Redis;
  private  logger = new Logger(RedisSessionStore.name);
  constructor() {}

  async onModuleInit(): Promise<void> {
    const cfg = getRedisConfig();
    this.client = new Redis(cfg);
    this.client.on('error', (err) => {
      this.logger.error(`Redis error: ${err.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.client) return;

    try {
      await this.client.quit();
    } catch(err) {
        this.logger.warn(`Redis quit() failed, forcing disconnect: ${err instanceof Error ? err.message : String(err)}`);
      this.client.disconnect();
    }
  }


  async create(
    sessionId: string,
    data: { code: string; hostParticipantId: string; expiresAt: number; roomName: string },
    invites: string[],
    ttlSeconds: number,
  ): Promise<boolean> {
    if (ttlSeconds <= 0) {
      throw new Error('ttlSeconds must be positive');
    }
    // Atomic claim: reserve the code first (SET NX). Two concurrent creators of
    // the same random 6-char code now cannot both win — the loser gets `null`
    // from SET and re-generates instead of HSET-overwriting the winner.
    const claimed = await this.tryCreate(data.code, ttlSeconds);
    if (claimed === null) return false;

    const key = `${ROOM_HASH_KEY_PREFIX}${data.code}`;
    const indexKey = `${SESSION_INDEX_PREFIX}${sessionId}`;
    try {
      const multi = this.client.multi();
      multi.hset(key, {
        sessionId,
        code: data.code,
        hostParticipantId: data.hostParticipantId,
        expiresAt: String(data.expiresAt),
        roomName: data.roomName,
        loginKeys: JSON.stringify(invites),
      });
      multi.set(indexKey, data.code, 'EX', ttlSeconds); // same TTL, kept in sync
      multi.expire(key, ttlSeconds);
      const results = await multi.exec();
      if (results?.some(([err]) => err)) {
        const errors = results.filter(([err]) => err).map(([err]) => err?.message);
        throw new Error(`Redis transaction failed: ${errors.join(', ')}`);
      }
    } catch (err) {
      // The claim was already set by tryCreate above. If the room write failed
      // for any reason, the code would otherwise be wedged until the claim's
      // TTL expires (up to SESSION_TTL) — and the next retry for this code would
      // see the stale claim and return `false` to the caller. Release it here so
      // the code can be retried (or claimed by a different creator) immediately.
      void this.client.del(`${ROOM_CLAIM_KEY_PREFIX}${data.code}`).catch(() => {});
      throw err;
    }
    return true;
  }

  /**
   * Atomically reserve `code` by claiming a throwaway string key with `SET NX`.
   * Returns `true` when this caller owns the code, `null` when another creator
   * claimed it first (callers should regenerate). The claim TTL mirrors the
   * room TTL so a stale claim from a crashed creator is eventually swept.
   */
  async tryCreate(code: string, ttlSeconds: number): Promise<boolean | null> {
    const claimKey = `${ROOM_CLAIM_KEY_PREFIX}${code}`;
    const result = await this.client.set(claimKey, 'claimed', 'EX', ttlSeconds, 'NX');
    return result === 'OK' ? true : null;
  }

  async get(code: string): Promise<{ sessionId: string; code: string; hostParticipantId: string; roomName: string; invites: Set<string>; expiresAt: number } | null> {
    const key = `${ROOM_HASH_KEY_PREFIX}${code}`;
    const fields = await this.client.hgetall(key);
    if (!fields || !fields.sessionId) return null;
    let loginKeys: string[] = [];
    if (fields.loginKeys) {
      try { loginKeys = JSON.parse(fields.loginKeys); } catch { /* ignore */ }
    }
    return {
      sessionId: fields.sessionId,
      code: fields.code,
      hostParticipantId: fields.hostParticipantId,
      roomName: fields.roomName ?? '',
      invites: new Set(loginKeys),
      expiresAt: Number(fields.expiresAt),
    };
  }

  async updateInvites(code: string, loginKeys: string[]): Promise<number> {
    const key = `${ROOM_HASH_KEY_PREFIX}${code}`;
    const sessionId = await this.client.hget(key, 'sessionId');
    if (!sessionId) {
      throw new Error(`Room ${code} not found`);
    }
    await this.client.hset(key, 'loginKeys', JSON.stringify(loginKeys));
    return loginKeys.length;
  }

  async hasInvite(participantId: string, code: string): Promise<AccessCheck> {
    const room = await this.get(code);
    if (!room) return { allowed: false, reason: 'unknown' };
    if (room.expiresAt < Math.floor(Date.now() / 1000)) return { allowed: false, reason: 'expired' };
    if (participantId === room.hostParticipantId) return { allowed: true,  reason: 'host',    roomName: room.roomName };
    if (room.invites.has(participantId)) return { allowed: true,  reason: 'invited', roomName: room.roomName };
    return { allowed: false, reason: 'notInvited' };
  }

  
}
