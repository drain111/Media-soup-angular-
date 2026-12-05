import { HttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { type Socket } from 'socket.io-client';
import { describe, expect, it, vi } from 'vitest';
import { ChatMessage, JoinAck } from '../models/call.model';
import { SocketGatewayService } from './socket.gateway.service';
import { SOCKET_FACTORY } from './socket-factory.token';

type Handler = (...args: unknown[]) => void;

/**
 * Controllable stand-in for a connected Socket. Listeners registered via `on`
 * can be fired manually with `emitEvent`, so tests can drive the connect /
 * wait-for-connect handshake and every inbound broadcast stream.
 */
interface FakeSocket extends Record<string, unknown> {
  on: (event: string, cb: Handler) => FakeSocket;
  off: (event: string, cb?: Handler) => FakeSocket;
  emit: ReturnType<typeof vi.fn>;
  emitWithAck: ReturnType<typeof vi.fn>;
  removeAllListeners: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  /** Events registered via `on`, in order (for assertions). */
  registeredEvents: string[];
  /** Fire every listener previously registered for `event`. */
  emitEvent: (event: string, ...args: unknown[]) => void;
}

function createFakeSocket(): FakeSocket {
  const listeners: Record<string, Handler[]> = {};
  const socket: FakeSocket = {
    registeredEvents: [],
    on: (event, cb) => {
      (listeners[event] ??= []).push(cb);
      socket.registeredEvents.push(event);
      return socket;
    },
    off: (event, cb) => {
      if (!cb) delete listeners[event];
      else if (listeners[event]) listeners[event] = listeners[event].filter((l) => l !== cb);
      return socket;
    },
    emit: vi.fn(),
    emitWithAck: vi.fn(),
    removeAllListeners: vi.fn(() => {
      for (const k of Object.keys(listeners)) delete listeners[k];
    }),
    close: vi.fn(),
    emitEvent: (event, ...args) => (listeners[event] ?? []).slice().forEach((cb) => cb(...args)),
  };
  return socket;
}

const TOKEN = 'test-token';
const TOKEN_URL = '/api/session/token';


const joinAck: JoinAck = {
  id: 'me',
  name: 'Me',
  count: 1,
  peers: [],
  existingProducers: [],
  isAdmin:true
};

/**
 * Build a fresh TestBed where:
 *  - the HttpClient is a controllable stub (token result per test),
 *  - the socket.io `io` factory is a fresh fake returning a fresh FakeSocket.
 *
 * Each call is fully isolated — no shared state leaks between tests. The
 * socket is exposed so tests can fire its events directly via `emitEvent`.
 */
function makeTestBed(tokenResult: { token: string } | Error = { token: TOKEN }) {
  const httpGet = vi.fn((url: string) => {
    if (url !== TOKEN_URL) return throwError(() => new Error('unexpected url ' + url));
    return tokenResult instanceof Error ? throwError(() => tokenResult) : of(tokenResult);
  });

  const socket = createFakeSocket();
  const ioFake = vi.fn(() => socket as unknown as Socket);

  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      SocketGatewayService,
      { provide: HttpClient, useValue: { get: httpGet } },
      { provide: SOCKET_FACTORY, useValue: ioFake },
    ],
  });

  const gateway = TestBed.inject(SocketGatewayService);
  return { gateway, httpGet, socket, ioFake };
}

describe('SocketGatewayService', () => {
  it('connects and returns the joinRoom ack on success', async () => {
    const { gateway, socket, httpGet, ioFake } = makeTestBed();
    socket.emitWithAck.mockResolvedValue(joinAck);

    // waitForConnect registers a 'connect' listener; fire it to resolve.
    const ackPromise = gateway.connect('CODE', 'Tester');
    await vi.waitFor(() => expect(socket.registeredEvents).toContain('connect'));
    socket.emitEvent('connect');
    const ack = await ackPromise;

    expect(ack).toEqual(joinAck);
    expect(httpGet).toHaveBeenCalledWith(TOKEN_URL);
    expect(ioFake).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ auth: { token: TOKEN } }),
    );
    expect(socket.emitWithAck).toHaveBeenCalledWith('joinRoom', { code: 'CODE', displayName: 'Tester' });
  });

  it('rejects connect when the token fetch fails', async () => {
    const { gateway, socket, ioFake } = makeTestBed(new Error('no token'));

    await expect(gateway.connect('CODE', 'Tester')).rejects.toThrow(/authenticate/i);
    expect(ioFake).not.toHaveBeenCalled();
    expect(socket.emitWithAck).not.toHaveBeenCalled();
  });

  it('rejects connect when the token response has no token', async () => {
    const { gateway, ioFake } = makeTestBed({ token: '' });

    await expect(gateway.connect('CODE', 'Tester')).rejects.toThrow(/authenticate/i);
    expect(ioFake).not.toHaveBeenCalled();
  });

  it('resolves on the socket connect event (waitForConnect)', async () => {
    const { gateway, socket } = makeTestBed();
    socket.emitWithAck.mockResolvedValue(joinAck);

    const p = gateway.connect('CODE', 'Tester');

    await vi.waitFor(() => expect(socket.registeredEvents).toContain('connect'));
    socket.emitEvent('connect');

    await expect(p).resolves.toEqual(joinAck);
  });

  it('rejects connect when the socket never connects (timeout)', async () => {
    vi.useFakeTimers();
    try {
      const { gateway } = makeTestBed();

      const p = gateway.connect('CODE', 'Tester');
       await Promise.all([
        expect(p).rejects.toThrow('timeout'),   // attached first, so no unhandled rejection
        vi.advanceTimersByTimeAsync(30_001),    // flushes the token promise, then fires the timer
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
  it('typed commands emit the correct event with payload', async () => {
    const { gateway, socket } = makeTestBed();
    (gateway as unknown as { socket: FakeSocket }).socket = socket;
    socket.emitWithAck.mockResolvedValue({
      transportId: 't1',
      iceParameters: {},
      iceCandidates: [],
      dtlsParameters: {},
    });

    const transportCmd: { direction: 'send' } = { direction: 'send' };
    await gateway.createTransport(transportCmd);
    expect(socket.emitWithAck).toHaveBeenCalledWith('createTransport', transportCmd);

    socket.emitWithAck.mockClear();
    socket.emitWithAck.mockResolvedValue({ id: 'p1' });
    const produceCmd: { transportId: string; kind: 'audio'; rtpParameters: object } = {
      transportId: 't1',
      kind: 'audio',
      rtpParameters: {},
    };
    await gateway.produce(produceCmd);
    expect(socket.emitWithAck).toHaveBeenCalledWith('produce', produceCmd);
  });

  it('sendChat returns a ChatMessage ack and emits with the right event', async () => {
    const { gateway, socket } = makeTestBed();
    (gateway as unknown as { socket: FakeSocket }).socket = socket;
    const ackChat: ChatMessage = { id: 'c1', authorId: 'me', name: 'Me', text: 'hi', ts: 1 };
    socket.emitWithAck.mockResolvedValue(ackChat);

    const result = await gateway.sendChat({ text: 'hi' });

    expect(result).toEqual(ackChat);
    expect(socket.emitWithAck).toHaveBeenCalledWith('chat:send', { text: 'hi' });
  });

  it('commands reject when the gateway is not connected', async () => {
    const { gateway, socket } = makeTestBed();
    await expect(gateway.sendChat({ text: 'hi' })).rejects.toThrow('not connected');
    expect(socket.emitWithAck).not.toHaveBeenCalled();
  });

  it('leaveRoom emits leaveRoom and resets the socket', () => {
    const { gateway, socket } = makeTestBed();
    (gateway as unknown as { socket: FakeSocket }).socket = socket;

    gateway.leaveRoom();

    expect(socket.emit).toHaveBeenCalledWith('leaveRoom');
    expect(socket.removeAllListeners).toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalled();
    expect((gateway as unknown as { socket: null }).socket).toBeNull();
  });

  it('disconnect() tears down without emitting leaveRoom', () => {
    const { gateway, socket } = makeTestBed();
    (gateway as unknown as { socket: FakeSocket }).socket = socket;

    gateway.disconnect();

    expect(socket.emit).not.toHaveBeenCalledWith('leaveRoom');
    expect(socket.close).toHaveBeenCalled();
    expect((gateway as unknown as { socket: null }).socket).toBeNull();
  });

  it('attachBroadcasterThis registers every inbound event stream', () => {
    const { gateway, socket } = makeTestBed();
    (gateway as unknown as { socket: FakeSocket }).socket = socket;

    (gateway as unknown as { attachBroadcasterThis: () => void }).attachBroadcasterThis();

    const events = socket.registeredEvents;
    expect(events).toContain('chat:message');
    expect(events).toContain('joinedRoom');
    expect(events).toContain('leftRoom');
    expect(events).toContain('newProducer');
    expect(events).toContain('pauseState');
  });

  it('chatMessage$ fires when the socket emits chat:message', () => {
    const { gateway, socket } = makeTestBed();
    (gateway as unknown as { socket: FakeSocket }).socket = socket;
    (gateway as unknown as { attachBroadcasterThis: () => void }).attachBroadcasterThis();

    const received: ChatMessage[] = [];
    gateway.chatMessage$.subscribe((m) => received.push(m));

    const message: ChatMessage = { id: 'c1', authorId: 'other', name: 'Bob', text: 'hello', ts: 1 };
    socket.emitEvent('chat:message', message);

    expect(received).toEqual([message]);
  });

  it('joinedRoom$ normalises a single peer to an array', () => {
    const { gateway, socket } = makeTestBed();
    (gateway as unknown as { socket: FakeSocket }).socket = socket;
    (gateway as unknown as { attachBroadcasterThis: () => void }).attachBroadcasterThis();

    const received: unknown[] = [];
    gateway.joinedRoom$.subscribe((p) => received.push(p));

    socket.emitEvent('joinedRoom', { id: 'p1', name: 'Alice' });

    expect(received).toEqual([[{ id: 'p1', name: 'Alice' }]]);
  });

  it('leftRoom$ stringifies the leaving id', () => {
    const { gateway, socket } = makeTestBed();
    (gateway as unknown as { socket: FakeSocket }).socket = socket;
    (gateway as unknown as { attachBroadcasterThis: () => void }).attachBroadcasterThis();

    const received: string[] = [];
    gateway.leftRoom$.subscribe((id) => received.push(id));

    socket.emitEvent('leftRoom', 42);

    expect(received).toEqual(['42']);
  });
});
