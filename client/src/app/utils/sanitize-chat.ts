/**
 * Sanitize a user-supplied chat text before it is either displayed (client)
 * or stored (server).
 *
 * Angular's text interpolation already escapes HTML, so this is defense
 * in depth — but it also defends against a future `[innerHTML]` usage and
 * catches the case where an untrusted backend pushes raw content to us.
 *
 * The output is a plain-text, length-bounded string: no control characters,
 * no CR/LF, no HTML angle brackets, no NUL bytes.
 */
const CONTROL_CHARS = /\p{Cc}/gu;
const ANGLE_BRACKETS = /[<>]/g;
const MAX_LEN = 500;

export function sanitizeChatText(input: unknown): string {
  if (typeof input !== 'string') return '';
  return input
    .replace(CONTROL_CHARS, '')
    .replace(ANGLE_BRACKETS, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LEN);
}
