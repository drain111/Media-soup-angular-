import { describe, expect, it } from 'vitest';
import { createRoomSchema, MAX_ROOM_NAME, MAX_INVITES } from '../src/schemas/create-room.schema.js';

describe('createRoomSchema', () => {
  it('accepts a plain, well-formed payload', () => {
    const r = createRoomSchema.safeParse({ roomName: 'My Room', loginKeys: ['a@b.c', 'd@e.f'] });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.roomName).toBe('My Room');
      expect(r.data.loginKeys).toEqual(['a@b.c', 'd@e.f']);
    }
  });

  it('defaults loginKeys to [] when omitted', () => {
    const r = createRoomSchema.safeParse({ roomName: 'Solo' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.loginKeys).toEqual([]);
  });

  it('rejects a missing or non-string roomName', () => {
    expect(createRoomSchema.safeParse({ loginKeys: ['a'] }).success).toBe(false);
    expect(createRoomSchema.safeParse({ roomName: 123 }).success).toBe(false);
    expect(createRoomSchema.safeParse({ roomName: null }).success).toBe(false);
    expect(createRoomSchema.safeParse({}).success).toBe(false);
  });

  it('rejects an empty roomName (whitespace only is also empty after stripping)', () => {
    expect(createRoomSchema.safeParse({ roomName: '   ' }).success).toBe(false);
    expect(createRoomSchema.safeParse({ roomName: '<<>' }).success).toBe(false); // stripped to ''
  });

  it('rejects a roomName longer than MAX_ROOM_NAME', () => {
    const r = createRoomSchema.safeParse({ roomName: 'x'.repeat(MAX_ROOM_NAME + 1) });
    expect(r.success).toBe(false);
  });

  it('accepts a roomName exactly MAX_ROOM_NAME', () => {
    const r = createRoomSchema.safeParse({ roomName: 'x'.repeat(MAX_ROOM_NAME) });
    expect(r.success).toBe(true);
  });

  it('sanitizes roomName (stripText: control chars, angle brackets, collapsed whitespace)', () => {
    const r = createRoomSchema.safeParse({ roomName: '  a< b >\tc ' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.roomName).toBe('a b c');
  });

  it('coerces a non-array loginKeys to []', () => {
    const r = createRoomSchema.safeParse({ roomName: 'ok', loginKeys: 'string-not-an-array' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.loginKeys).toEqual([]);
  });

  it('rejects non-string loginKeys entries', () => {
    for (const badLoginKeys of [[1, 2], ['', null], ['ok', {}], ['ok', []], ['ok', 42]]) {
      expect(createRoomSchema.safeParse({ roomName: 'ok', loginKeys: badLoginKeys }).success).toBe(
        false,
        `expected to reject loginKeys: ${JSON.stringify(badLoginKeys)}`,
      );
    }
  });

  it('sanitizes each loginKey with stripText', () => {
    const r = createRoomSchema.safeParse({ roomName: 'ok', loginKeys: ['  a@b <c>  ' ] });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.loginKeys).toEqual(['a@b c']);
  });

  it('drops sanitized-to-empty loginKeys entries', () => {
    const r = createRoomSchema.safeParse({
      roomName: 'ok',
      loginKeys: ['a', '', '   ', '<<', '>>', '<>', '\x00'],
    });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.loginKeys).toEqual(['a']);
  });

  it('caps loginKeys at MAX_INVITES', () => {
    const keys = Array.from({ length: MAX_INVITES + 20 }, (_, i) => `user${i}@x.com`);
    const r = createRoomSchema.safeParse({ roomName: 'ok', loginKeys: keys });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.loginKeys).toHaveLength(MAX_INVITES);
      expect(r.data.loginKeys[0]).toBe('user0@x.com');
    }
  });
});
