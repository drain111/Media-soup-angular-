import { describe, expect, it } from 'vitest';
import { joinRoomInput } from '../src/schemas/joinRoom.schema.js';

describe('joinRoomInput schema', () => {
  it('accepts a valid code + displayName', () => {
    const r = joinRoomInput.safeParse({ code: 'TESTROOM1', displayName: 'Host User' });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.code).toBe('TESTROOM1');
      expect(r.data.displayName).toBe('Host User');
    }
  });

  it('rejects an empty / missing code', () => {
    for (const payload of [{ code: '' }, { code: undefined }, { displayName: 'x' }]) {
      const r = joinRoomInput.safeParse(payload);
      expect(r.success).toBe(false);
    }
  });

  it('rejects a room code longer than 50 chars', () => {
    const r = joinRoomInput.safeParse({ code: 'x'.repeat(51), displayName: 'A' });
    expect(r.success).toBe(false);
    // 50 is allowed (headroom over the 32-char hex room codes)
    expect(joinRoomInput.safeParse({ code: 'x'.repeat(50), displayName: 'A' }).success).toBe(true);
    // a non-string code is rejected
    expect(joinRoomInput.safeParse({ code: 42, displayName: 'A' }).success).toBe(false);
  });

  it('coerces a non-string displayName to "" (so the name fallback chain works)', () => {
    for (const value of [42, null, undefined, [], { n: 1 }]) {
      const r = joinRoomInput.safeParse({ code: 'TESTROOM1', displayName: value });
      expect(r.success).toBe(true);
      if (r.success) expect(r.data.displayName).toBe('');
    }
  });

  it('strips control chars / angle brackets and collapses whitespace from displayName', () => {
    // Input carries an HTML tag + a control char: the result must have no raw
    // angle brackets left (so a `<script>` smuggled in via the name is defanged)
    // and whitespace must be single-spaced + trimmed.
    const input = '  John  <script>\u0007Doe ';
    const r = joinRoomInput.safeParse({ code: 'C', displayName: input });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.displayName).not.toContain('<');
      expect(r.data.displayName).not.toContain('>');
      // no control chars remained — the whole point of stripText
      expect([...r.data.displayName].some((c) => c.charCodeAt(0) < 32)).toBe(false);
      expect(r.data.displayName).not.toMatch(/\s{2,}/);
      expect(r.data.displayName).not.toMatch(/^\s|\s$/);
      expect(r.data.displayName).toBe('John scriptDoe');
    }
  });

  it('allows an empty displayName (joiner name falls back to auth name) but caps at 50', () => {
    // empty string is valid input; the handler falls back to user.name/loginKey
    expect(joinRoomInput.safeParse({ code: 'C', displayName: '' }).success).toBe(true);
    expect(joinRoomInput.safeParse({ code: 'C', displayName: 'x'.repeat(50) }).success).toBe(true);
    expect(joinRoomInput.safeParse({ code: 'C', displayName: 'x'.repeat(51) }).success).toBe(false);
  });
});
