import { Injectable, NotFoundException, Optional, Inject } from '@nestjs/common';
import type { Server, Socket } from 'socket.io';
import { RedisRoomStore } from './redis-room-store.service.js';
import { RoomLocksService } from './room-locks.service.js';
import type { LockKind } from './room-locks.service.js';
import { MediasoupService } from './mediasoup/mediasoup.service.js';
import { MediasoupRegistryService } from './mediasoup/mediasoup-registry.service.js';
import { type SessionUser } from '@mediasoup/shared';

export type { LockKind };

/** Extract a producer's lock kind from its mediasoup object. */
function lockKindOf(producer: { kind: string; appData?: unknown }): LockKind | null {
  if (producer.kind === 'audio') return 'mic';
  const source = (producer.appData as { source?: string } | undefined)?.source;
  return source === 'screen' ? 'screen' : 'cam';
}

/** Token identifying RoomGateway's handleDisconnect dependency. */
export const ROOM_GATEWAY_DISCONNECT = 'ROOM_GATEWAY_DISCONNECT';

/**
 * Admin moderation business logic. Every method assumes the caller is the
 * room's host (enforced by `HostGuard` on the gateway) and takes the room
 * code explicitly so tests can call the service without a socket.
 *
 * The gateway wires the socket.io `Server` in via `attachServer` (the
 * gateway owns `@WebSocketServer()`), and reuses RoomGateway's
 * `handleDisconnect` for kick + self-kick so all the mediasoup/rate-limit
 * cleanup stays in one place.
 */
@Injectable()
export class AdminService {
  private server: Server | null = null;

  constructor(
    private readonly redisStore: RedisRoomStore,
    private readonly locks: RoomLocksService,
    private readonly mediasoup: MediasoupService,
    private readonly registry: MediasoupRegistryService,
    @Optional() @Inject(ROOM_GATEWAY_DISCONNECT)
    private readonly roomGatewayDisconnect: ((socket: Socket) => Promise<void> | void) | null,
  ) {}

  /** Called by the gateway once the socket.io Server is attached. */
  attachServer(server: Server): void {
    this.server = server;
  }

  // ---- room lookup ------------------------------------------------------------

  private async requireRoom(code: string): Promise<void> {
    const room = await this.redisStore.get(code);
    if (!room) throw new NotFoundException('Room not found');
  }

  private async socketsIn(code: string): Promise<Socket[]> {
    if (!this.server) return [];
    const sockets = (await this.server.in(code).fetchSockets()) as unknown as Socket[];
    return sockets;
  }

  private async findSocket(code: string, loginKey: string): Promise<Socket | undefined> {
    const sockets = await this.socketsIn(code);
    return sockets.find((s) => this.loginKeyOf(s) === loginKey);
  }

  private loginKeyOf(socket: Socket): string | undefined {
    return (socket.data?.user as SessionUser | undefined)?.loginKey;
  }

  // ---- lock application (shared by mute/camOff/screenOff + their *-all variants) ----

  private async applyLock(code: string, targetLoginKey: string, kind: LockKind): Promise<{ ok: boolean }> {
    await this.requireRoom(code);
    // The host is immune: never lock the admin's own media, even if a stale
    // socket or invite entry makes the host look like a target.
    if (targetLoginKey === await this.hostKey(code)) return { ok: true };
    await this.locks.setLock(code, targetLoginKey, kind);
    const target = await this.findSocket(code, targetLoginKey);
    if (target) await this.setProducerState(code, target, kind, true);
    const state = await this.locks.listFor(code);
    const keys: string[] = [];
    for (const [lk, kinds] of state) if (kinds.includes(kind)) keys.push(lk);
    this.broadcastLockState(code, kind, keys);
    return { ok: true };
  }

  private async applyUnlock(code: string, targetLoginKey: string, kind: LockKind): Promise<{ ok: boolean }> {
    await this.requireRoom(code);
    if (targetLoginKey === await this.hostKey(code)) return { ok: true };
    await this.locks.clearLock(code, targetLoginKey, kind);
    const target = await this.findSocket(code, targetLoginKey);
    if (target) await this.setProducerState(code, target, kind, false);
    const state = await this.locks.listFor(code);
    const keys: string[] = [];
    for (const [lk, kinds] of state) if (kinds.includes(kind)) keys.push(lk);
    this.broadcastLockState(code, kind, keys);
    return { ok: true };
  }

  private async applyLockAll(code: string, kind: LockKind): Promise<Record<string, string[]>> {
    await this.requireRoom(code);
    const targets = await this.otherLoginKeys(code);
    for (const lk of targets) {
      await this.locks.setLock(code, lk, kind);
      const socket = await this.findSocket(code, lk);
      if (socket) await this.setProducerState(code, socket, kind, true);
    }
    this.broadcastLockState(code, kind, targets);
    return { [kind]: targets };
  }

  private async applyUnlockAll(code: string, kind: LockKind): Promise<Record<string, string[]>> {
    await this.requireRoom(code);
    const targets = await this.otherLoginKeys(code);
    for (const lk of targets) {
      await this.locks.clearLock(code, lk, kind);
      const socket = await this.findSocket(code, lk);
      if (socket) await this.setProducerState(code, socket, kind, false);
    }
    this.broadcastLockState(code, kind, []);
    return { [kind]: [] };
  }

  /** Pause or resume every producer owned by `socket` in the room for `kind`. */
  private async setProducerState(
    code: string,
    socket: Socket,
    kind: LockKind,
    paused: boolean,
  ): Promise<void> {
    if (!this.server) return;
    const entries = this.registry
      .getProducersInRoom(code)
      .filter((e) => e.socketId === socket.id && !e.producer.closed && lockKindOf(e.producer) === kind);
    for (const { producer } of entries) {
      if (paused) void producer.pause();
      else void producer.resume();
      const meta = this.registry.getProducerMeta(producer.id);
      this.server.in(code).emit('pauseState', {
        producerId: producer.id,
        producerSocketId: meta?.socketId ?? socket.id,
        kind: producer.kind,
        paused,
      });
    }
  }

  // ---- generic lock toggle (per-peer, reversible) ---------------------------------

  /**
   * One endpoint for mute/unmute, cam-off/on, screen-off/on. The button
   * semantics are "flip this lock for this loginKey" — calling it twice in a
   * row returns the state to what it was, which is what the UI needs.
   * `scope: 'all'` locks everyone in the room EXCEPT the host.
   */
  async toggleLock(
    code: string,
    targetLoginKey: string | undefined,
    kind: LockKind,
    scope: 'peer' | 'all',
  ): Promise<{ ok: boolean; locked: boolean; loginKeys: string[] }> {
    await this.requireRoom(code);
    // scope: 'all' locks everyone in the room EXCEPT the host — the admin's
    // own media is never locked by these buttons. The per-peer path gets the
    // same immunity (a stale socket can make the host look like a target).
    const hostKey = await this.hostKey(code);
    const targets =
      scope === 'all'
        ? await this.otherLoginKeys(code)
        : targetLoginKey && targetLoginKey !== hostKey
          ? [targetLoginKey]
          : [];
    if (!targets.length) {
      // scope 'all' with nobody else in the room: broadcast the (now empty)
      // lock state and ack instead of erroring — the host's own media is never
      // locked, so "no targets" is a legitimate state, not a failure.
      this.broadcastLockState(code, kind, []);
      return { ok: true, locked: false, loginKeys: [] };
    }

    // Flip per-target: read the current lock, write the opposite.
    const before = new Map<string, boolean>();
    for (const loginKey of targets) before.set(loginKey, await this.locks.isLocked(code, loginKey, kind));
    for (const loginKey of targets) {
      const wasLocked = before.get(loginKey);
      if (wasLocked) await this.locks.clearLock(code, loginKey, kind);
      else await this.locks.setLock(code, loginKey, kind);
      const nowLocked = await this.locks.isLocked(code, loginKey, kind);
      const socket = await this.findSocket(code, loginKey);
      if (socket) await this.setProducerState(code, socket, kind, nowLocked);
    }
    // Tell every socket in the room the final per-peer state for this kind so
    // the client's UI flips in sync with the server (buttons, tiles, locks map).
    const state = await this.locks.listFor(code);
    const keys: string[] = [];
    for (const [loginKey, kinds] of state) if (kinds.includes(kind)) keys.push(loginKey);
    this.broadcastLockState(code, kind, keys);
    // Ack reflects the post-flip state of the targeted loginKeys.
    return { ok: true, locked: targets.some((k) => keys.includes(k)), loginKeys: keys };
  }

  /** The room's host loginKey (empty string when the room is unknown). */
  private async hostKey(code: string): Promise<string> {
    const record = await this.redisStore.get(code);
    return record?.hostParticipantId ?? '';
  }

  /** Every loginKey in the room except the host's — *-all buttons mute/cam-off/screen-off everyone but the admin. */
  private async otherLoginKeys(code: string): Promise<string[]> {
    const record = await this.redisStore.get(code);
    const hostKey = record?.hostParticipantId;
    const keys = new Set<string>();
    if (record) {
      for (const invite of record.invites) if (invite !== hostKey) keys.add(invite);
    }
    for (const lk of await this.connectedLoginKeys(code)) if (lk !== hostKey) keys.add(lk);
    return Array.from(keys);
  }

  private async connectedLoginKeys(code: string): Promise<string[]> {
    const sockets = await this.socketsIn(code);
    const seen = new Set<string>();
    for (const socket of sockets) {
      const lk = this.loginKeyOf(socket);
      if (lk) seen.add(lk);
    }
    return Array.from(seen);
  }

  /** Per-lock-state broadcast so peers' tiles + admin buttons stay in sync. */
  private broadcastLockState(code: string, kind: LockKind, lockedLoginKeys: string[]): void {
    if (!this.server) return;
    this.server.in(code).emit('lockState', { kind, loginKeys: lockedLoginKeys });
  }

  // ---- wire commands -----------------------------------------------------------------

  async mute(code: string, targetLoginKey: string): Promise<{ ok: boolean }> {
    return this.applyLock(code, targetLoginKey, 'mic');
  }

  async muteAll(code: string): Promise<Record<string, string[]>> {
    return this.applyLockAll(code, 'mic');
  }

  async camOff(code: string, targetLoginKey: string): Promise<{ ok: boolean }> {
    return this.applyLock(code, targetLoginKey, 'cam');
  }

  async camOffAll(code: string): Promise<Record<string, string[]>> {
    return this.applyLockAll(code, 'cam');
  }

  async screenOff(code: string, targetLoginKey: string): Promise<{ ok: boolean }> {
    return this.applyLock(code, targetLoginKey, 'screen');
  }

  async screenOffAll(code: string): Promise<Record<string, string[]>> {
    return this.applyLockAll(code, 'screen');
  }

  async unmute(code: string, targetLoginKey: string): Promise<{ ok: boolean }> {
    return this.applyUnlock(code, targetLoginKey, 'mic');
  }

  async unmuteAll(code: string): Promise<Record<string, string[]>> {
    return this.applyUnlockAll(code, 'mic');
  }

  async camOnAll(code: string): Promise<Record<string, string[]>> {
    return this.applyUnlockAll(code, 'cam');
  }

  async screenOnAll(code: string): Promise<Record<string, string[]>> {
    return this.applyUnlockAll(code, 'screen');
  }

  async kick(code: string, targetLoginKey: string): Promise<{ ok: boolean }> {
    const record = await this.redisStore.get(code);
    if (!record) throw new NotFoundException('Room not found');
    // Kicking yourself is treated as leaving the room.
    if (targetLoginKey === record.hostParticipantId) {
      const self = await this.findSocket(code, targetLoginKey);
      if (self && this.roomGatewayDisconnect) await this.roomGatewayDisconnect(self);
      return { ok: true };
    }
    const target = await this.findSocket(code, targetLoginKey);
    if (target && this.roomGatewayDisconnect) await this.roomGatewayDisconnect(target);
    // Remove the kicked loginKey from the invite list so they cannot rejoin
    // with the room code.
    const invites = Array.from(record.invites);
    const next = invites.filter((k) => k !== targetLoginKey);
    await this.redisStore.updateInvites(code, next);
    return { ok: true };
  }

  async invite(code: string, loginKeys: string[]): Promise<{ count: number }> {
    await this.requireRoom(code);
    const record = await this.redisStore.get(code);
    const seen = new Set(Array.from(record?.invites ?? []));
    for (const key of loginKeys) seen.add(key);
    const next = Array.from(seen).slice(0, 100);
    await this.redisStore.updateInvites(code, next);
    return { count: next.length };
  }

  async deleteRoom(code: string): Promise<{ ok: boolean }> {
    await this.requireRoom(code);
    await this.locks.clearAll(code);
    await this.redisStore.removeRoom(code);
    this.mediasoup.cleanupRoom(code);
    const sockets = await this.socketsIn(code);
    for (const socket of sockets) {
      socket.emit('roomDeleted', { by: 'host' });
      void socket.disconnect(true);
    }
    return { ok: true };
  }
}