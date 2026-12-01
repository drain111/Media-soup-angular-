import { Injectable, Logger } from '@nestjs/common';
import { jwtVerify } from 'jose';
import { Socket } from 'socket.io';
import { getSessionSecret, type SessionUser } from '@mediasoup/shared';

const logger = new Logger('AuthGuard');

@Injectable()
export class AuthGuard {
  private readonly key: Uint8Array;

  constructor() {
    this.key = getSessionSecret();
  }

  async verify(token: string): Promise<SessionUser | undefined> {
    try {
      const { payload } = await jwtVerify(token, this.key, { algorithms: ['HS256'] });
      const loginKey = payload['loginKey'];
      if (!payload.sub || typeof loginKey !== 'string') return undefined;
      const name = payload['name'];
      return { id: payload.sub, loginKey, name: typeof name === 'string' ? name : undefined };
    } catch (_e) {
      logger.warn('JWT verification failed ' + _e);
      return undefined;
    }
  }

  getToken(socket: Socket): string | null {
    // `auth` is in-memory and never serialized into logs / URL bars /
    // Referer headers — that's the only credential path that should be
    // live in production.
    //
    // The `query.token` fallback was for the "share a URL" learning flow.
    // Anything that lands in the query string is visible in server access
    // logs, browser history, and Referer headers, so a long-lived 8h JWT
    // there is a leak. Enable it only in dev via `WS_ALLOW_QUERY_TOKEN=1`.
    const auth = socket.handshake.auth as Record<string, string> | undefined;
    if (auth?.token) return auth.token;

    if (process.env['NODE_ENV'] !== 'production' && process.env['WS_ALLOW_QUERY_TOKEN'] === '1') {
      const query = socket.handshake.query as Record<string, string>;
      if (query.token) return query.token;
    }

    return null;
  }
}
