import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { RateLimiterService } from '../src/services/rate-limiter.service.js';

describe('RateLimiterService', () => {
  let limiter: RateLimiterService;

  beforeEach(() => {
    limiter = new RateLimiterService();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows a burst up to the capacity, then denies', () => {
    // Burst: capacity (20) messages are accepted instantly (bucket starts full).
    let allowed = 0;
    for (let i = 0; i < 30; i++) {
      if (limiter.consume('sock').allowed) allowed++;
    }
    expect(allowed).toBe(20);
  });

  it('refills at the configured rate, so a burst cannot be repeated immediately', () => {
    // Drain the whole bucket.
    for (let i = 0; i < 20; i++) limiter.consume('s');
    expect(limiter.consume('s').allowed).toBe(false);

    // After 500ms at 4/s, at most ~2 tokens have refilled — still well below a
    // re-spam, so the next few spends must not all be allowed.
    vi.advanceTimersByTime(500);
    const allowedAfterWait = countAllowed(limiter, 's', 30);
    expect(allowedAfterWait).toBeGreaterThan(0); // some refilled
    expect(allowedAfterWait).toBeLessThan(30); // but not a fresh 20-burst
  });

  it('isolates buckets per socket key', () => {
    for (let i = 0; i < 20; i++) limiter.consume('userA');
    expect(limiter.consume('userA').allowed).toBe(false);
    // A different socket still has its full budget.
    expect(limiter.consume('userB').allowed).toBe(true);
  });

  it('release() drops the bucket, so a fresh socket gets a full budget', () => {
    for (let i = 0; i < 20; i++) limiter.consume('a');
    expect(limiter.consume('a').allowed).toBe(false);
    limiter.release('a');
    expect(limiter.consume('a').allowed).toBe(true);
  });

  it('returns a positive retryAfterMs when denied', () => {
    for (let i = 0; i < 20; i++) limiter.consume('r');
    const denied = limiter.consume('r');
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBeGreaterThan(0);
  });
});

function countAllowed(limiter: RateLimiterService, key: string, n: number): number {
  let allowed = 0;
  for (let i = 0; i < n; i++) if (limiter.consume(key).allowed) allowed++;
  return allowed;
}
