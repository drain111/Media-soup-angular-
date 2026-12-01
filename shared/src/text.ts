// Plain-text sanitize: strip control chars (drop), angle brackets (no HTML),
// collapse whitespace, trim. Callers then pipeline `.min(1, '...').max(...)`
// on top for length rules.
/* eslint-disable no-control-regex -- stripText's whole job IS to match + drop control chars */
export const stripText = (s: string) =>
  s.replace(/[\u0000-\u001F\u007F\u00A0<>]/g, '').replace(/\s+/g, ' ').trim();
/* eslint-enable no-control-regex */
