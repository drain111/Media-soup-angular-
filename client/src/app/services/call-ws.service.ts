import { Injectable, OnDestroy, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { io, Socket } from 'socket.io-client';
import { signal } from '@angular/core';
import { lastValueFrom } from 'rxjs';

export type JoinState = 'disconnected' | 'connecting' | 'joined' | 'fail';

export interface ServerPeerInfo {
  id: string;
  name: string;
}

export interface JoinAck {
  id: string;
  name: string;
  count: number;
  rtpCapabilities?: object;
  peers: ServerPeerInfo[];
  existingProducers:Record<string, unknown>[];
  chat?: ChatMessage[];
}

/** A chat message — mirrors the server's `ChatMessage` (send/receive history). */
export interface ChatMessage {
  id: string;
  authorId: string;
  name: string;
  text: string;
  ts: number;
}

@Injectable({ providedIn: 'root' })
export class CallWsService implements OnDestroy {
  readonly state = signal<JoinState>('disconnected');
  /** Peers in the room (server broadcast) — id + display name, used for remote-tile names. */
  readonly peers = signal<ServerPeerInfo[]>([]);
  /** When `state` == fail this holds a message. */
  readonly errorMsg = signal<string | null>(null);
  /** Our own user id, set from the joinRoom ack. */
  readonly myId = signal<string>('');
  /** Router rtpCapabilities from the joinRoom ack — used by mediasoup-client. */
  readonly rtpCapabilities = signal<object | null>(null);
  /** Live mute / camera state — drives real track.enabled toggling. */
  readonly micOn = signal(true);
  readonly camOn = signal(true);
  readonly connected = signal(0);
  readonly existingProducers = signal<unknown[]>([]);
  /** Room chat history from the joinRoom ack — ChatService mirrors this into its own state. */
  readonly chat = signal<ChatMessage[]>([]);
  /** Fired with a fresh ack every time a (re)join succeeds, including on auto-reconnect. Consumed by CallMediasoupService to rebuild transports. */
  onRejoined: ((ack: JoinAck) => void) | null = null;
  /** Dispatches live `chat:message` events to their single subscriber (ChatService). Null when nothing is listening. */
  onChatMessage: ((message: unknown) => void) | null = null;

  private socket: Socket | null = null;
  private http = inject(HttpClient);
  private currentCode = '';
  private currentDisplayName = '';
  private rejoining = false;

  get wsUrl(): string {
    if (typeof window === 'undefined') return 'http://localhost:3002';
    const host = window.location.host;
    return host.replace(/:\d+$/, ':3002').replace(/^https:/, 'wss:');
  }

  ngOnDestroy(): void { this.reset(); }

  async joinRoom(code: string, displayName: string): Promise<boolean> {
    this.reset();
    this.state.set('connecting');
    this.currentCode = code;
    this.currentDisplayName = displayName;
    const token = await this.fetchToken().catch(() => '');
    if (!token) {
      this.fail('Cannot authenticate — you may need to log in again.');
      return false;
    }

    this.socket = io(this.wsUrl, {
      transports: ['websocket'],
      auth: { token },
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 4000,
      reconnectionAttempts: 20,
    });

    this.attachRoomListeners(this.socket);

    try {
      await this.waitForConnect(30000);
      const ack = await this.performJoin(this.socket, code, displayName);
      this.applyJoinAck(ack);

      // On a dropped-and-recovered transport, socket.io reuses this socket
      // instance and fires 'connect' again — but the SERVER sees a brand
      // new connection (new server-side Socket, no room membership, no
      // mediasoup transports). Re-run the join handshake so state matches.
      this.socket.on('connect', () => {
        if (this.rejoining) return; // guard re-entrancy if 'connect' fires twice quickly
        this.rejoining = true;
        void this.performJoin(this.socket!, this.currentCode, this.currentDisplayName)
          .then((rejoinAck) => {
            this.applyJoinAck(rejoinAck);
            this.onRejoined?.(rejoinAck);
          })
          .catch((err) => {
            this.fail(err instanceof Error ? err.message : 'Reconnect failed.');
          })
          .finally(() => {
            this.rejoining = false;
          });
      });

      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not (allowed|invited)/i.test(msg)) {
        this.fail("You're not invited to this session. Please ask the host to invite you.");
      } else if (/reconnect_failed/i.test(msg)) {
        this.fail('Could not connect to the video server. Check your network and try again.');
      } else if (/timeout/i.test(msg)) {
        this.fail('Connecting timed out. Please try again.');
      } else if (/missing token|log in error/i.test(msg)) {
        this.fail('You may need to log in again.');
      } else {
        this.fail(msg || 'Failed to join the room.');
      }
      return false;
    }
  }

  private performJoin(socket: Socket, code: string, displayName: string): Promise<JoinAck> {
    return socket.emitWithAck('joinRoom', { code, displayName }) as Promise<JoinAck>;
  }

  private applyJoinAck(ack: JoinAck): void {
    if (ack?.id) this.myId.set(ack.id);
    if (ack?.rtpCapabilities) this.rtpCapabilities.set(ack.rtpCapabilities);
    this.peers.set(ack.peers ?? []);
    this.connected.set(ack.count);
    this.existingProducers.set(ack.existingProducers ?? []);
    this.chat.set(ack.chat ?? []);
  }

  private attachRoomListeners(socket: Socket): void {
    // Live chat for this room. Note the sender is EXCLUDED from this broadcast
    // (the server uses socket.to(room)); they receive their own message back via
    // the `chat:send` ack instead. So this only ever delivers *other* people's
    // messages, which is exactly what a subscriber wants.
    socket.on('chat:message', (message: unknown) => {
      this.onChatMessage?.(message)
    });
    // joinedRoom: server payload is an array of RoomJoinData (no count — one join per event).
    socket.on('joinedRoom', (incoming: unknown) => {
      const list = Array.isArray(incoming) ? incoming : [incoming];
      const newPeers = list as ServerPeerInfo[];
      if (newPeers.some((p) => p.id)) {
        this.peers.update((current) => [
          ...current,
          ...newPeers.filter((p) => !current.some((c) => c.id === p.id)),
        ]);
        this.connected.update((c) => c + newPeers.filter((p) => p.id).length);
      }
    });
    // leftRoom: server payload is the leaving socket.id (plain string).
    socket.on('leftRoom', (leavingId: unknown) => {
      const id = String(leavingId);
      const existed = this.peers().some((p) => p.id === id);
      if (existed) {
        this.peers.update((current) => current.filter((p) => p.id !== id));
        this.connected.update((c) => Math.max(0, c - 1));
      }
    });
  }

  leaveRoom(): void {
    this.socket?.emit('leaveRoom');
    this.reset();
  }

  getSocket(): Socket | null { return this.socket; }

  on(event: string, fn: (...args: unknown[]) => void): void { this.socket?.on(event, fn); }
  off(event: string, fn: (...args: unknown[]) => void): void { this.socket?.off(event, fn); }
  emit(event: string, ...args: unknown[]): void { this.socket?.emit(event, ...args); }

  /** Look up a peer's display name by socket id — used to label remote tiles. */
  peerName(socketId: string): string {
    return this.peers().find((p) => p.id === socketId)?.name ?? 'Guest';
  }

  private reset(): void {
    const s = this.socket;
    this.socket = null;
    this.rejoining = false;
    s?.removeAllListeners();
    s?.close();
    this.state.set('disconnected');
    this.peers.set([]);
    this.connected.set(0);
    this.errorMsg.set(null);
    this.micOn.set(true);
    this.camOn.set(true);
    this.myId.set('');
    this.rtpCapabilities.set(null);
    this.chat.set([]);
  }

  private fail(msg: string): void {
    const s = this.socket;
    this.socket = null;
    s?.removeAllListeners(); s?.close();
    this.state.set('fail');
    this.connected.set(0);
    this.errorMsg.set(msg);
  }

  private async fetchToken(): Promise<string | null> {
    try {
      const resp = await lastValueFrom(
        this.http.get<{ token: string }>('/api/session/token'),
      );
      if (resp?.token) {
        return resp?.token;
      }
      else {
        console.error('Failed to obtain token');
        return null;
      }
    }
    catch (e) {
      console.error('Failed to obtain token', e);
      return null;
    }
  }

  private waitForConnect(ms: number): Promise<void> {
    const socket = this.socket!;
    return new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.off('connect', onConnect);
        socket.off('connect_error', onError);
        socket.off('reconnect_failed', onReconnectFailed);
        fn();
      };
      const onConnect = () => finish(resolve);
      const onReconnectFailed = () => finish(() => reject(new Error('reconnect_failed')));
      const onError = (err: Error) => {
        if (/missing token|log in error|not (allowed|invited)/i.test(err.message)) {
          finish(() => reject(err));
        }
      };
      const timer = setTimeout(() => finish(() => reject(new Error('timeout'))), ms);
      socket.on('connect', onConnect);
      socket.on('connect_error', onError);
      socket.on('reconnect_failed', onReconnectFailed);
    });
  }
}