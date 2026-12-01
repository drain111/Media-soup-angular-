/**
 * What the login cookie carries and what the API exposes about the logged-in
 * user. Re-exported from `@mediasoup/shared` so the server and websocket
 * server both agree on the shape (they both derive the user from the same
 * signed JWT).
 */
export type { SessionUser, AccessCheck } from '@mediasoup/shared';
