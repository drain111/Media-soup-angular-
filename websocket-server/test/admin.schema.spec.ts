import { describe, expect, it } from 'vitest';
import { adminTargetSchema, adminInviteSchema } from '../src/schemas/admin.schema.js';

describe('adminTargetSchema', () => {
  it('accepts a valid loginKey', () => {
    const r = adminTargetSchema.safeParse({ loginKey: 'user@example.com' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.loginKey).toBe('user@example.com');
  });

  it('rejects a non-string loginKey', () => {
    for (const value of [42, null, undefined, [], {}]) {
      expect(adminTargetSchema.safeParse({ loginKey: value }).success).toBe(false);
    }
    expect(adminTargetSchema.safeParse({}).success).toBe(false);
  });

  it('rejects an empty loginKey', () => {
    expect(adminTargetSchema.safeParse({ loginKey: '' }).success).toBe(false);
  });

  it('rejects a loginKey longer than 100 chars', () => {
    expect(adminTargetSchema.safeParse({ loginKey: 'x'.repeat(101) }).success).toBe(false);
    expect(adminTargetSchema.safeParse({ loginKey: 'x'.repeat(100) }).success).toBe(true);
  });

  it('strips control chars / angle brackets via stripText', () => {
    const r = adminTargetSchema.safeParse({ loginKey: 'us<er>example.com' });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.loginKey).toBe('userexample.com');
  });
});

describe('adminInviteSchema', () => {
  it('accepts a valid loginKeys array', () => {
    const r = adminInviteSchema.safeParse({ loginKeys: ['a@example.com', 'b@example.com'] });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.loginKeys).toHaveLength(2);
  });

  it('rejects an empty array', () => {
    expect(adminInviteSchema.safeParse({ loginKeys: [] }).success).toBe(false);
  });

  it('rejects a non-array loginKeys', () => {
    for (const value of ['a@example.com', 42, null, undefined, {}]) {
      expect(adminInviteSchema.safeParse({ loginKeys: value }).success).toBe(false);
    }
  });

  it('rejects more than 50 loginKeys', () => {
    const keys = Array.from({ length: 51 }, (_, i) => `u${i}@example.com`);
    expect(adminInviteSchema.safeParse({ loginKeys: keys }).success).toBe(false);
    const ok = Array.from({ length: 50 }, (_, i) => `u${i}@example.com`);
    expect(adminInviteSchema.safeParse({ loginKeys: ok }).success).toBe(true);
  });

  it('sanitizes each entry (strips control chars / angle brackets)', () => {
    const r = adminInviteSchema.safeParse({ loginKeys: ['<a>@example.com', 'b\u0007@example.com'] });
    expect(r.success).toBe(true);
    if (r.success) {
      expect(r.data.loginKeys[0]).toBe('a@example.com');
      expect(r.data.loginKeys[1]).toBe('b@example.com');
    }
  });
});