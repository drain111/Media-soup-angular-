// Plain-text only: strip control chars (drop), angle brackets (no HTML),
// collapse whitespace, trim. `chatSendSchema` then pipelines on
// `.min(1, '...').max(...)`.
/* eslint-disable no-control-regex -- stripText's whole job IS to match + drop control chars */
export const stripText = (s: string) =>
  s.replace(/[\u0000-\u001F\u007F\u00A0<>]/g, '').replace(/\s+/g, ' ').trim();
/* eslint-enable no-control-regex */

export function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function generateRoomCode(): string {
  return crypto.randomUUID()
    .replace(/-/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}
