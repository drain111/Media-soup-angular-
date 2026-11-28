import { z } from 'zod';
import { stripText } from '../utils/utils.js';

// Server-generated room codes are 32-char uppercase hex; 50 gives headroom
// without letting a client smuggle in an arbitrarily long string that becomes
// a Redis key (used by RedisGuard) — the same concern as the chat cap.
export const MAX_ROOM_CODE = 50;

// Mirrors chatMessageSchema.name.max(50): the display name is broadcast to
// the WHOLE room on join (ack + joinedRoom announcement), so cap AND sanitize
// it here rather than relying on the client's own trimming.
export const MAX_DISPLAY_NAME = 50;

/**
 * What the client sends to `joinRoom`, validated + shaped by Zod.
 *
 * `displayName` is intentionally lenient on the way in: it may be missing,
 * null, or a non-string (42, an array, ...). We coerce any non-string to ''
 * so the server-side fallback chain (`displayName → user.name → loginKey`)
 * always receives a clean string, instead of crashing on `.trim()`.
 */
export const joinRoomInput = z.object({
  code: z.string().min(1, 'Room code is required').max(MAX_ROOM_CODE),
  displayName: z
    .preprocess((v) => (typeof v === 'string' ? v : ''), z.string())
    .transform(stripText)
    .pipe(z.string().max(MAX_DISPLAY_NAME)),
});

export type JoinRoomInput = z.infer<typeof joinRoomInput>;
