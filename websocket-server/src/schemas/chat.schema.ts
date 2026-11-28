import { z } from 'zod';
import { stripText } from '../utils/utils.js';

export const MAX_CHAT_TEXT = 500;

/** What the client sends to chat:send. */
export const chatSendInput = z.object({ text: z.string() });
export const chatSendSchema = z
  .object({
    text: z
      .string()
      .transform(stripText)
      .pipe(z.string().min(1, 'Message text is required').max(MAX_CHAT_TEXT)),
  });

/** A chat message: stored in Redis and broadcast to the whole room. */
export const chatMessageSchema = z.object({
  id: z.string().min(1),
  authorId: z.string().min(1),
  // name is also user-supplied (the display name the joiner chose), so it
  // gets the same strip treatment.
  name: z.string().max(50),
  text: z.string().min(1).max(MAX_CHAT_TEXT),
  ts: z.coerce.number().int().min(0),
});

export type ChatMessage = z.infer<typeof chatMessageSchema>;
export type ChatSend = z.infer<typeof chatSendSchema>;
