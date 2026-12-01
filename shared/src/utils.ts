/**
 * Parse a non-negative integer from an env string, falling back when the
 * value is absent, blank, or not a whole number >= 0.
 */
export function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/** Generate a 6-char uppercase alphanum room code. */
export function generateRoomCode(): string {
  return crypto
    .randomUUID()
    .replace(/-/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}
