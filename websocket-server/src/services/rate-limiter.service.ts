import { Injectable } from '@nestjs/common';

export interface RateLimitResult {
  allowed: boolean;
  /** When `allowed` is false: how long until the next message is accepted. */
  retryAfterMs?: number;
}

/**
 * Fixed-capacity token bucket keyed by an arbitrary string (a socket id in
 * practice). Lets a caller through up to `capacity` actions in a burst, then
 * caps them at `refillPerSec` actions per second, refilling as they go.
 *
 * In-memory: room members are invite-only and short-lived, and the buckets
 * are pruned via `release()` on disconnect, so a per-process map is fine here
 * (and avoids a Redis round-trip on every chat message).
 */
@Injectable()
export class RateLimiterService {
  private static readonly CAPACITY = 20;
  private static readonly REFILL_PER_SEC = 4;
  private static readonly REFILL_PER_MS = RateLimiterService.REFILL_PER_SEC / 1000;

  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();

  /** Attempt to spend one token. Returns whether the action may proceed. */
  consume(key: string): RateLimitResult {
    const now = Date.now();
    const bucket = this.buckets.get(key) ?? { tokens: RateLimiterService.CAPACITY, updatedAt: now };
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(RateLimiterService.CAPACITY, bucket.tokens + elapsed * RateLimiterService.REFILL_PER_MS);
    bucket.updatedAt = now;

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.buckets.set(key, bucket);
      return { allowed: true };
    }

    const deficit = 1 - bucket.tokens;
    this.buckets.set(key, bucket);
    return { allowed: false, retryAfterMs: Math.ceil(deficit / RateLimiterService.REFILL_PER_MS) };
  }

  /** Drop a key's bucket. Called on disconnect so sockets do not accumulate. */
  release(key: string): void {
    this.buckets.delete(key);
  }
}
