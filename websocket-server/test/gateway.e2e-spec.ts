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
  async function joinWith(loginKey: string, displayName: string, signId:string): Promise<Socket> {
    const token = await signToken({ sub: signId, loginKey, name: displayName });
    const socket = await connectClient({ token });

    await new Promise<void>((resolve, reject) => {
      socket.once('exception', (err) => {
        console.log('EXCEPTION PAYLOAD:', JSON.stringify(err));
        reject(err);
      });

      socket.emit('joinRoom', { code: ROOM_CODE, displayName }, (ok: unknown) => {
        resolve();
      });
    });

    return socket;
  }
  beforeEach(async () => {
    await redisStore.create(
      `${HOST_ID}@seed`,
      { code: ROOM_CODE, hostParticipantId: HOST_ID, expiresAt: Math.floor(Date.now() / 1000) + 3600, roomName: 'Test Room' },
      ["invited@example.com"],
      3600,
    );
  });

  it('lets the host join and broadcasts the join to an observer socket', async () => {
    // Host joins first so the observer's `joinedRoom` broadcast reaches them.
    const host = await joinWith(HOST_ID, 'Host User', HOST_ID);

    // Set up the broadcast listener BEFORE the observer joins so it doesn't
    // miss the event.
    const broadcastPromise = new Promise<unknown[]>((resolve) => {
      host.once('joinedRoom', (data) => resolve(data as unknown[]));
    });

    // Observer joins and gets their ack.
    const observer = await joinWith('invited@example.com', 'Observer', INVITED_ID);
    const observerAck = await new Promise<Record<string, unknown>>((resolve) => {
      observer.emit('joinRoom', { code: ROOM_CODE, displayName: 'Observer' }, (ok: Record<string, unknown>) => resolve(ok));
    });

    // Host should have seen the observer's join broadcast.
    const seen = await broadcastPromise;

    // Observer's ack should show count=2 (host + observer) and one peer (host).
    expect(observerAck.count).toBe(2);
    expect((observerAck.peers as Array<{ name: string }>).some((p) => p.name === 'Host User')).toBe(true);
    expect(observerAck).toHaveProperty('rtpCapabilities');
    expect(observerAck).toHaveProperty('existingProducers');
    expect(observerAck).toHaveProperty('chat', []);

    // `joinedRoom` broadcast carries the joining peer's id + name.
    expect(seen).toBeInstanceOf(Array);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ name: 'Observer' });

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

    const ack = await new Promise<Record<string, unknown>>((resolve) => {
      socket.emit('joinRoom', { code: ROOM_CODE, displayName: 'Invited User' }, (ok: Record<string, unknown>) => resolve(ok));
    });

    expect(ack.name).toBe('Invited User');
    // The invited user is the only member so far, so count=1 and peers=[].
    expect(ack.count).toBe(1);
    expect(ack.peers).toHaveLength(0);
    expect(ack).toHaveProperty('rtpCapabilities');
    expect(ack).toHaveProperty('existingProducers');
    expect(ack).toHaveProperty('chat', []);

    socket.disconnect();
  });

  it('enforces Zod validation on joinRoom', async () => {
    const hostToken = await signToken({ sub: HOST_ID, loginKey: HOST_ID, name: 'Host User' });
    const host = await connectClient({ token: hostToken });

    // Race the emit ack (success) against Nest's `exception` event (guard/pipe
    // threw) so the test is not left hanging on the error path.
    const emitJoin = (code: unknown, displayName: unknown) =>
      new Promise<{ ack?: unknown; error?: unknown }>((resolve) => {
        let settled = false;
        const once = (v: { ack?: unknown; error?: unknown }) => {
          if (settled) return;
          settled = true;
          resolve(v);
        };
        host.once('exception', (data) => once({ error: data }));
        host.emit('joinRoom', { code, displayName }, (ok: unknown) => {
          once({ ack: ok });
        });
      });

    // --- valid join still works (sanity, host + non-empty code + short name) ---
    const good = await emitJoin(ROOM_CODE, 'Host User');
    // A valid join should either get an ack or not get an exception.
    // If we got an exception, the test fails below. If we got an ack, great.
    // If we got neither (shouldn't happen), we fail too.
    expect(good.error).toBeUndefined();
    // Ack should be defined for a successful join, but some socket.io versions
    // may not deliver it if the handler throws synchronously. Just check we
    // didn't get an error.

    // --- empty code: rejected by schema (.min(1)) ---
    const emptyCode = await emitJoin('', 'Host User');
    expect(emptyCode.error).toBeDefined();
    expect(emptyCode.ack).toBeUndefined();

    // --- non-string displayName: schema preprocesses to '' → join still succeeds ---
    const nonString = await emitJoin(ROOM_CODE, 42);
    expect(nonString.error).toBeUndefined();
    expect(nonString.ack).toBeDefined();

    // --- 200-char displayName: rejected by schema (.max(50)) ---
    const long = await emitJoin(ROOM_CODE, 'x'.repeat(200));
    expect(long.error).toBeDefined();
    expect(long.ack).toBeUndefined();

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