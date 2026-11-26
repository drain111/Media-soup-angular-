import { InjectionToken } from '@angular/core';
import { io } from 'socket.io-client';

/**
 * DI seam for the socket.io-client `io` factory.
 *
 * `SocketGatewayService` injects this token instead of calling `io` directly,
 * so tests can supply a fake factory via providers without any `vi.mock`.
 * This is required because the `@angular/build:unit-test` builder's
 * `@vitest/mocker` transform rejects top-level `vi.mock` calls in
 * bundled spec files (see `node_modules/@angular/build/.../build-options.js`).
 */
export const SOCKET_FACTORY = new InjectionToken<typeof io>('SOCKET_FACTORY', {
  providedIn: 'root',
  factory: () => io,
});
