import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { type Socket } from 'socket.io-client';
import { Observable, Subject, lastValueFrom } from 'rxjs';
import { SOCKET_FACTORY } from './socket-factory.token';
import {
  AdminAllAck,
  AdminInviteAck,
  AdminInviteCmd,
  AdminTargetAck,
  AdminTargetCmd,
  AdminToggleLockAck,
  AdminToggleLockCmd,
  CanConsumeCmd,
  ChatMessage,
  ChatSendCmd,
  LockStateEvent,
  CloseProducerCmd,
  ConsumeAck,
  ConsumeCmd,
  ConnectTransportCmd,
  CreateTransportCmd,
  JoinAck,
  NewProducerEvent,
  PauseResumeCmd,
  PauseStateEvent,
  ProduceAck,
  ProduceCmd,
  ProducerClosedEvent,
  ResumeConsumerCmd,
  RoomDeletedEvent,
  ServerPeerInfo,
  TransportAck,
} from '../models/call.model';

/**
 * Owns the socket.io connection: token acquisition, connect/disconnect,
 * all typed commands (emitWithAck), and all typed inbound event streams
 * (Subject-backed Observables). Consumers never see a raw Socket.
 *
 * The Gateway is created fresh per joinRoom call; a subsequent
 * reconnect fires `rejoined` with a new JoinAck, so media/chat
 * services rebuild from the ack.
 */
@Injectable({ providedIn: 'root' })
export class SocketGatewayService {
  private http = inject(HttpClient);
  private readonly createSocket = inject(SOCKET_FACTORY);
  private socket: Socket | null = null;

  private currentCode = '';
  private currentDisplayName = '';
  private rejoining = false;

  // ---- inbound event streams (re-subscribable, no mutable callbacks) ----

  // Subjects deliberately outlive any single session: root-singleton consumers
  // (CallService, CallMediaService) subscribe once in their constructors and
  // must keep receiving across leave/rejoin. Never complete or replace these.
  private readonly joinedSubject$ = new Subject<JoinAck>();
  /** Every JoinAck that lands (first-join + each rejoin). */
  get joinedAck(): Observable<JoinAck> {
    return this.joinedSubject$.asObservable();
  }
  private readonly rejoinedSubject$ = new Subject<JoinAck>();
  /** Fires once for each re-join (auto-reconnect). First-join acks are never emitted here. */
  get rejoined(): Observable<JoinAck> {
    return this.rejoinedSubject$.asObservable();
  }
  private readonly chatMessageSubject$ = new Subject<ChatMessage>();
  readonly chatMessage$: Observable<ChatMessage> = this.chatMessageSubject$.asObservable();
  private readonly joinedRoomSubject$ = new Subject<ServerPeerInfo[]>();
  readonly joinedRoom$: Observable<ServerPeerInfo[]> = this.joinedRoomSubject$.asObservable();
  private readonly leftRoomSubject$ = new Subject<string>();
  readonly leftRoom$: Observable<string> = this.leftRoomSubject$.asObservable();
  private readonly newProducerSubject$ = new Subject<NewProducerEvent>();
  readonly newProducer$: Observable<NewProducerEvent> = this.newProducerSubject$.asObservable();
  private readonly pauseStateSubject$ = new Subject<PauseStateEvent>();
  readonly pauseState$: Observable<PauseStateEvent> = this.pauseStateSubject$.asObservable();
  private readonly producerClosedSubject$ = new Subject<ProducerClosedEvent>();
  readonly producerClosed$: Observable<ProducerClosedEvent> = this.producerClosedSubject$.asObservable();
  private readonly rejoinErrorSubject$ = new Subject<Error>();
  /** Fired when a reconnect re-join fails. Carries the underlying error so the UI can display it. */
  readonly rejoinError$: Observable<Error> = this.rejoinErrorSubject$.asObservable();
  private readonly roomDeletedSubject$ = new Subject<RoomDeletedEvent>();
  /** Fired when the host deletes the room — every in-room socket receives this. */
  readonly roomDeleted$: Observable<RoomDeletedEvent> = this.roomDeletedSubject$.asObservable();
  private readonly lockStateSubject$ = new Subject<LockStateEvent>();
  /** Fired after every admin lock toggle — the room's final HARD-lock state for one kind. */
  readonly lockState$: Observable<LockStateEvent> = this.lockStateSubject$.asObservable();

  // ---- connection lifecycle ----------------------------------------------

  get wsUrl(): string {
    if (typeof window === 'undefined') return 'http://localhost:3002';
    const host = window.location.host;
    return host.replace(/:\d+$/, ':3002').replace(/^https:/, 'wss:');
  }

  async connect(code: string, displayName: string): Promise<JoinAck> {
    this.currentCode = code;
    this.currentDisplayName = displayName;

    const token = await this.fetchToken().catch(() => '');
    if (!token) throw new Error('Cannot authenticate — you may need to log in again.');

    this.socket = this.createSocket(this.wsUrl, {
      transports: ['websocket'],
      auth: { token },
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 4000,
      reconnectionAttempts: 20,
    });

    this.attachBroadcasterThis();

    await this.waitForConnect(30000);
    const ack = await this.emitWithAck<JoinAck>('joinRoom', { code, displayName });
    this.joinedSubject$.next(ack);
    // First-join ack — NOT a `rejoined` event.

    // On a dropped-and-recovered transport, socket.io reuses this socket
    // instance and fires 'connect' again — the SERVER sees a brand new
    // connection (new server-side Socket, no room membership, no mediasoup
    // transports). Re-run the join handshake so state matches.
    this.socket.on('connect', () => {
      if (this.rejoining) return;
      this.rejoining = true;
      void this.emitWithAck<JoinAck>('joinRoom', { code: this.currentCode, displayName: this.currentDisplayName })
        .then((rejoinAck) => {
          this.joinedSubject$.next(rejoinAck);
          this.rejoinedSubject$.next(rejoinAck);
        })
        .catch((err) => {
          this.rejoinErrorSubject$.next(err instanceof Error ? err : new Error('Reconnect failed.'));
        })
        .finally(() => {
          this.rejoining = false;
        });
    });

    return ack;
  }

  disconnect(): void {
    this.reset();
  }

  // ---- typed commands (all emitWithAck-backed) ---------------------------

  createTransport(cmd: CreateTransportCmd): Promise<TransportAck> {
    return this.emitWithAck<TransportAck>('createTransport', cmd);
  }

  connectTransport(cmd: ConnectTransportCmd): Promise<void> {
    return this.emitWithAck<void>('connectTransport', cmd);
  }

  produce(cmd: ProduceCmd): Promise<ProduceAck> {
    return this.emitWithAck<ProduceAck>('produce', cmd);
  }

  canConsume(cmd: CanConsumeCmd): Promise<boolean> {
    return this.emitWithAck<boolean>('canConsume', cmd);
  }

  consume(cmd: ConsumeCmd): Promise<ConsumeAck> {
    return this.emitWithAck<ConsumeAck>('consume', cmd);
  }

  resumeConsumer(cmd: ResumeConsumerCmd): Promise<void> {
    return this.emitWithAck<void>('resumeConsumer', cmd);
  }

  pauseResume(cmd: PauseResumeCmd): Promise<void> {
    return this.emitWithAck<void>('pauseResume', cmd);
  }

  /** Ask the server to close one producer (the client has already closed its side). */
  closeProducer(cmd: CloseProducerCmd): Promise<void> {
    return this.emitWithAck<void>('closeProducer', cmd);
  }

  sendChat(cmd: ChatSendCmd): Promise<ChatMessage> {
    return this.emitWithAck<ChatMessage>('chat:send', cmd);
  }

  // ---- admin moderation (host-only; the server rejects non-hosts) ----------

  adminMute(cmd: AdminTargetCmd): Promise<AdminTargetAck> {
    return this.emitWithAck<AdminTargetAck>('admin:mute', cmd);
  }

  adminMuteAll(): Promise<AdminAllAck> {
    return this.emitWithAck<AdminAllAck>('admin:muteAll');
  }

  adminCamOff(cmd: AdminTargetCmd): Promise<AdminTargetAck> {
    return this.emitWithAck<AdminTargetAck>('admin:camOff', cmd);
  }

  adminCamOffAll(): Promise<AdminAllAck> {
    return this.emitWithAck<AdminAllAck>('admin:camOffAll');
  }

  adminScreenOff(cmd: AdminTargetCmd): Promise<AdminTargetAck> {
    return this.emitWithAck<AdminTargetAck>('admin:screenOff', cmd);
  }

  adminScreenOffAll(): Promise<AdminAllAck> {
    return this.emitWithAck<AdminAllAck>('admin:screenOffAll');
  }

  adminUnmute(cmd: AdminTargetCmd): Promise<AdminTargetAck> {
    return this.emitWithAck<AdminTargetAck>('admin:unmute', cmd);
  }

  adminUnmuteAll(): Promise<AdminAllAck> {
    return this.emitWithAck<AdminAllAck>('admin:unmuteAll');
  }

  adminCamOnAll(): Promise<AdminAllAck> {
    return this.emitWithAck<AdminAllAck>('admin:camOnAll');
  }

  adminScreenOnAll(): Promise<AdminAllAck> {
    return this.emitWithAck<AdminAllAck>('admin:screenOnAll');
  }

  adminKick(cmd: AdminTargetCmd): Promise<AdminTargetAck> {
    return this.emitWithAck<AdminTargetAck>('admin:kick', cmd);
  }

  adminInvite(cmd: AdminInviteCmd): Promise<AdminInviteAck> {
    return this.emitWithAck<AdminInviteAck>('admin:invite', cmd);
  }

  adminDeleteRoom(): Promise<AdminTargetAck> {
    return this.emitWithAck<AdminTargetAck>('admin:deleteRoom');
  }

  /**
   * Flip one HARD lock — mute/unmute, cam-off/on, screen-off/on — for one peer
   * (`scope: 'peer'`) or everyone but the host (`scope: 'all'`). The server is
   * the source of truth; the ack + `lockState$` broadcast carry the final state.
   */
  adminToggleLock(cmd: AdminToggleLockCmd): Promise<AdminToggleLockAck> {
    return this.emitWithAck<AdminToggleLockAck>('admin:toggleLock', cmd);
  }

  leaveRoom(): void {
    this.socket?.emit('leaveRoom');
    this.reset();
  }

  // ---- private helpers ----------------------------------------------------

  private attachBroadcasterThis(): void {
    const socket = this.socket;
    if (!socket) return;
    socket.on('chat:message', (message: unknown) => this.chatMessageSubject$.next(message as ChatMessage));
    socket.on('joinedRoom', (incoming: unknown) => {
      const list = Array.isArray(incoming) ? incoming : [incoming];
      this.joinedRoomSubject$.next(list as ServerPeerInfo[]);
    });
    socket.on('leftRoom', (leavingId: unknown) => {
      this.leftRoomSubject$.next(String(leavingId));
    });
    socket.on('newProducer', (p: unknown) => {
      this.newProducerSubject$.next(p as NewProducerEvent);
    });
    socket.on('pauseState', (p: unknown) => {
      this.pauseStateSubject$.next(p as PauseStateEvent);
    });
    socket.on('producerClosed', (p: unknown) => {
      this.producerClosedSubject$.next(p as ProducerClosedEvent);
    });
    socket.on('roomDeleted', (p: unknown) => {
      this.roomDeletedSubject$.next(p as RoomDeletedEvent);
    });
    socket.on('lockState', (p: unknown) => {
      this.lockStateSubject$.next(p as LockStateEvent);
    });
  }

  private emitWithAck<T>(event: string, payload?: unknown): Promise<T> {
    const socket = this.socket;
    if (!socket) return Promise.reject(new Error('Gateway not connected'));
    return socket.emitWithAck(event, payload) as Promise<T>;
  }

  private reset(): void {
    const s = this.socket;
    this.socket = null;
    this.rejoining = false;
    s?.removeAllListeners();
    s?.close();
    // Subjects are session-independent — never completed, so that
    // root-singleton subscribers keep working for the next call session.
  }

  private async fetchToken(): Promise<string> {
    const resp = await lastValueFrom(this.http.get<{ token: string }>('/api/session/token'));
    if (!resp?.token) throw new Error('Failed to obtain token');
    return resp.token;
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
