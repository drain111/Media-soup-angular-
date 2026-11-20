/**
 * Pure time-formatting helpers. Keep them in utils so the client doesn't
 * scatter `padStart(2, '0')` calls across components.
 */

export function formatTime(ts: number): string {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}
