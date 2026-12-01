import type { SessionUser as SharedSessionUser } from '@mediasoup/shared';

/**
 * The login-cookie user shape is shared with the websocket server (it verifies
 * the same JWT and derives the same `SessionUser` from `socket.data.user`).
 * The HTTP layer adds the signed token so `/api/session/token` can hand it back
 * for the socket handshake — that token field is stripped before the user is
 * serialized to the client (see SessionController).
 */
export interface SessionUser extends SharedSessionUser {
  /** The signed session cookie (JWT), exposed server-side only. */
  token?: string;
}
