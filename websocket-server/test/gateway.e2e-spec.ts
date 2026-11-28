import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Test } from '@nestjs/testing';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { SignJWT } from 'jose';
import { io, Socket } from 'socket.io-client';
import { AppModule } from '../src/app.module.js';
import { RedisRoomStore } from '../src/services/redis-room-store.service.js';
import type { INestApplication } from '@nestjs/common';

const SESSION_SECRET = process.env['SESSION_SECRET'] || 'dev-only-secret-change-me-0123456789abcdef';
const PORT = 6380;
const WS_URL = `http://127.0.0.1:${PORT}`;

async function signToken(payload: { sub: string; loginKey: string; name?: string }): Promise<string> {
  const key = new TextEncoder().encode(SESSION_SECRET);
  return new SignJWT({ loginKey: payload.loginKey, name: payload.name })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(payload.sub)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(key);
}

function connectClient(auth: Record<string, string>): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = io(WS_URL, { transports: ['websocket'], auth, reconnection: false });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', (err) => reject(err));
  });
}

describe('AppGateway (e2e)', () => {
  //let redisContainer: StartedRedisContainer;
  let app: INestApplication;
  let redisStore: RedisRoomStore;

  const HOST_ID = 'google:host-sub';
  const INVITED_ID = 'google:invited-sub';
  const STRANGER_ID = 'google:stranger-sub';
  const ROOM_CODE = 'TESTROOM1';

  beforeAll(async () => {
    //can't manage to permanently open the podman ports in windows for some reason, only temporary, therefore I spawn the instances. Hope that when I test the software as a docker image I can uncomment this for easy CI/CD deployment
    /*redisContainer = await new RedisContainer('redis:7-alpine').start();

    process.env['SESSION_SECRET'] = SESSION_SECRET;
    process.env['REDIS_HOST'] = '127.0.0.1';
    process.env['REDIS_PORT'] = String(redisContainer.getMappedPort(6379));
    process.env['REDIS_DB'] = '0';
    process.env['REDIS_NAMESPACE'] = 'e2e-test';*/

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useWebSocketAdapter(new IoAdapter(app));
    await app.listen(PORT);

    redisStore = moduleRef.get(RedisRoomStore);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    //await redisContainer?.stop();
  });

  beforeEach(async () => {
    await redisStore.create(
      `${HOST_ID}@seed`,
      { code: ROOM_CODE, hostParticipantId: HOST_ID, expiresAt: Math.floor(Date.now() / 1000) + 3600, roomName: 'Test Room' },
      [INVITED_ID],
      3600,
    );
  });

  it('lets the host join and broadcasts the join to an observer socket', async () => {
    const hostToken = await signToken({ sub: HOST_ID, loginKey: 'host@example.com', name: 'Host User' });
    const obsToken = await signToken({ sub: INVITED_ID, loginKey: 'invited@example.com', name: 'Observer' });
    const host = await connectClient({ token: hostToken });
    const observer = await connectClient({ token: obsToken });

    // Observer joins first so the host's `joinedRoom` broadcast reaches them.
    await new Promise<void>((resolve, reject) => {
      observer.emit('joinRoom', { code: ROOM_CODE, displayName: 'Observer' }, (err: unknown, _ok: unknown) =>
        err ? reject(err) : resolve(),
      );
    });

    const broadcast = new Promise<unknown[]>((resolve) => {
      observer.once('joinedRoom', (data) => resolve(data as unknown[]));
    });

    // Emit with an ack callback to read the handler's returned JoinAck, and
    // wait for the observer to see the `joinedRoom` broadcast in parallel.
    const [rawAck, seen] = await Promise.all([
      new Promise<unknown>((resolve, reject) => {
        host.emit('joinRoom', { code: ROOM_CODE, displayName: 'Host User' }, (err: unknown, ok: unknown) =>
          err ? reject(err) : resolve(ok),
        );
      }),
      broadcast,
    ]);
    // Shape the ack into the parts we assert on, so the test does not need
    // the server's `JoinAck` type (which would be an internal import).
    const ack = rawAck as {
      name: string;
      count: number;
      peers: Array<{ id: string; name: string }>;
    };

    expect(ack.name).toBe('Host User');
    expect(ack.count).toBe(1); // observer was already in the room
    expect(ack.peers).toHaveLength(1);
    expect(ack.peers[0].name).toBe('Observer');
    expect(rawAck).toHaveProperty('rtpCapabilities');
    expect(rawAck).toHaveProperty('existingProducers');
    expect(rawAck).toHaveProperty('chat', []);
    // `joinedRoom` broadcast carries the joining peer's id + name.
    expect(seen).toBeInstanceOf(Array);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ name: 'Host User' });

    host.disconnect();
    observer.disconnect();
  });

  it('rejects connection with a missing token', async () => {
    await expect(connectClient({})).rejects.toThrow();
  });

  it('rejects connection with an invalid token', async () => {
    await expect(connectClient({ token: 'not-a-real-jwt' })).rejects.toThrow();
  });

  it('lets an invited (non-host) user join and receive a full JoinAck', async () => {
    const token = await signToken({ sub: INVITED_ID, loginKey: 'invited@example.com', name: 'Invited User' });
    const socket = await connectClient({ token });

    const ack = await new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.emit('joinRoom', { code: ROOM_CODE, displayName: 'Invited User' }, (err: unknown, ok: Record<string, unknown>) =>
        err ? reject(err) : resolve(ok),
      );
    });

    expect(ack.name).toBe('Invited User');
    expect(ack.count).toBe(0); // the invited user is the only member of the room
    expect(ack.peers).toHaveLength(0);
    expect(ack).toHaveProperty('rtpCapabilities');
    expect(ack).toHaveProperty('existingProducers');
    expect(ack).toHaveProperty('chat', []);

    socket.disconnect();
  });

  it('enforces Zod validation on joinRoom', async () => {
    const hostToken = await signToken({ sub: HOST_ID, loginKey: 'host@example.com', name: 'Host User' });
    const host = await connectClient({ token: hostToken });

    // Race the emit ack (success) against Nest's `exception` event (guard/pipe
    // threw) so the test is not left hanging on the error path.
    const emitJoin = (code: unknown, displayName: unknown) =>
      new Promise<{ ok?: unknown; error?: unknown }>((resolve) => {
        let settled = false;
        const once = (v: { ok?: unknown; error?: unknown }) => {
          if (settled) return;
          settled = true;
          host.off('exception');
          resolve(v);
        };
        host.once('exception', (data) => once({ error: data }));
        host.emit('joinRoom', { code, displayName }, (err: unknown, ok: unknown) => {
          if (err) once({ error: err });
          else once({ ok });
        });
      });

    // --- valid join still works (sanity, host + non-empty code + short name) ---
    const good = await emitJoin(ROOM_CODE, 'Host User');
    expect(good.ok).toBeDefined();
    expect(good.error).toBeUndefined();

    // --- empty code: rejected by schema (.min(1)) ---
    const emptyCode = await emitJoin('', 'Host User');
    expect(emptyCode.error).toBeDefined();
    expect(emptyCode.ok).toBeUndefined();

    // --- non-string displayName: schema preprocesses to '' → join still succeeds ---
    const nonString = await emitJoin(ROOM_CODE, 42);
    expect(nonString.error).toBeUndefined();
    expect(nonString.ok).toBeDefined();

    // --- 200-char displayName: rejected by schema (.max(50)) ---
    const long = await emitJoin(ROOM_CODE, 'x'.repeat(200));
    expect(long.error).toBeDefined();
    expect(long.ok).toBeUndefined();

    host.disconnect();
  });

  it('rejects an authenticated but uninvited user at the room-join step', async () => {
    const token = await signToken({ sub: STRANGER_ID, loginKey: 'stranger@example.com', name: 'Stranger' });
    const socket = await connectClient({ token }); // connection itself succeeds — auth passed

    const errorOrJoin = await new Promise<{ event: string; data: unknown }>((resolve) => {
      socket.on('joinedRoom', (data) => resolve({ event: 'joinedRoom', data }));
      socket.on('exception', (data) => resolve({ event: 'exception', data })); // Nest WS default error channel
      socket.emit('joinRoom', { code: ROOM_CODE, displayName: 'Stranger' });
    });

    expect(errorOrJoin.event).toBe('exception');

    socket.disconnect();
  });
});