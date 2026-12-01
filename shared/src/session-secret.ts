const DEV_FALLBACK_SECRET = 'dev-only-secret-change-me-0123456789abcdef';

/**
 * Resolve the JWT signing key for shared session tokens.
 *
 * Both the HTTP server and the websocket server sign/verify the same session
 * JWT, so this logic — and the dev fallback string — has to match in exactly
 * two places or the two apps stop accepting each other's tokens. Keeping it in
 * one shared function removes that drift risk.
 *
 * Production REQUIRES SESSION_SECRET (>= 32 chars); the dev fallback is used
 * only outside production so local runs work without an env file.
 */
export function getSessionSecret(env: Record<string, string | undefined> = process.env): Uint8Array {
  const isProduction = env['NODE_ENV'] === 'production';
  const secret = env['SESSION_SECRET'] ?? (isProduction ? '' : DEV_FALLBACK_SECRET);
  if (secret.length < 32) {
    throw new Error('SESSION_SECRET must be set (at least 32 characters)');
  }
  return new TextEncoder().encode(secret);
}
