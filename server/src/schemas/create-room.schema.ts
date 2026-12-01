import { z } from 'zod';
import { stripText } from '@mediasoup/shared';

/**
 * What the client sends to `POST /api/rooms`, validated + shaped by Zod.
 *
 * Mirrors the WebSocket server's `joinRoomInput` / `chatSendSchema` pattern:
 * the schema is the source of truth — it rejects invalid payloads AND produces
 * the clean value the controller stores. (A class-validator DTO without
 * `@MaxLength`/nested item checks silently accepted `[123,"",null]` and empty
 * `roomName`; this schema does not.)
 *
 * `loginKeys` is the whitelist of participants allowed into the room. We
 * normalize it aggressively:
 *   - non-array input is coerced to `[]` ("no invites"),
 *   - only genuine non-empty strings are kept,
 *   - each entry is sanitized with `stripText`,
 *   - at most `MAX_INVITES` are kept (the rest are dropped).
 * This keeps the Redis `loginKeys` JSON array bounded and well-formed, even
 * if a client tries to push 50k entries.
 */
export const MAX_ROOM_NAME = 200;
export const MAX_INVITES = 100;

/** A single invited loginKey, after sanitization. */
const loginKey = z
  .string({ message: 'loginKeys: each entry must be a string' })
  .transform(stripText);

export const createRoomSchema = z.object({
  // Required. Sanitize + enforce 1..MAX_ROOM_NAME characters.
  roomName: z
    .string({ message: 'roomName: must be a string' })
    .transform(stripText)
    .pipe(z.string().min(1, 'roomName: must not be empty').max(MAX_ROOM_NAME)),

  // Optional; defaults to [] when absent. Each entry is sanitized.
  loginKeys: z
    .preprocess((v) => (Array.isArray(v) ? v : []), z.array(loginKey))
    .transform((arr) => arr.filter((k) => k.length > 0).slice(0, MAX_INVITES)),
});

export type CreateRoomInput = z.infer<typeof createRoomSchema>;
