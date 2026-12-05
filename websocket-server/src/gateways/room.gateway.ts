import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayInit,
  OnGatewayDisconnect,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import type { RouterRtpCapabilities } from 'mediasoup/types';
import { AuthGuard } from '../guards/auth.guard.js';
import { RedisGuard } from '../guards/redis.guard.js';
import { Logger, UseGuards } from '@nestjs/common';
import { RoomJoinData } from '../dto/roomJoin.dto.js';
import { type SessionUser, ZodValidationPipe } from '@mediasoup/shared';
import { MediasoupService } from '../services/mediasoup/mediasoup.service.js';
import { ChatStore } from '../services/chat-store.service.js';
import { RateLimiterService } from '../services/rate-limiter.service.js';
import { RedisRoomStore } from '../services/redis-room-store.service.js';
import { RoomLocksService, type LockKind } from '../services/room-locks.service.js';
import { joinRoomInput } from '../schemas/joinRoom.schema.js';
import type { ChatMessage } from '../schemas/chat.schema.js';

type JoinAck = RoomJoinData & {
  count: number;
  isAdmin: boolean;
  rtpCapabilities: RouterRtpCapabilities;
  peers: RoomJoinData[];
  existingProducers: Record<string, unknown>[];
  chat: ChatMessage[];
};

/**
 * Owns the socket lifecycle on the wire: join, leave, and disconnect.
 *
 * The auth handshake that runs once per socket (token from `socket.handshake.auth`)
 * is defined here on `afterInit` because it is global to the namespace — any
 * later gateway in this namespace still receives the socket with
 * `socket.data.user` set. `handleDisconnect` is here too because it is the
 * only place that owns "this socket is gone, reconcile the room" — it is what
 * lets us clean up mediasoup state, drop the rate-limit bucket, tell the
 * room via `leftRoom`, and (when the room empties) destroy the router.
 */
@WebSocketGateway()
export class RoomGateway implements OnGatewayInit, OnGatewayDisconnect {
  constructor(
    private readonly auth: AuthGuard,
    private readonly mediasoup: MediasoupService,
    private readonly chat: ChatStore,
    private readonly rateLimiter: RateLimiterService,
    private readonly redisStore: RedisRoomStore,
    private readonly locks: RoomLocksService,
  ) {}

  private logger = new Logger(RoomGateway.name);

  @WebSocketServer()
  server: Server;

  @UseGuards(RedisGuard)
  @SubscribeMessage('joinRoom')
  async handleJoin(
    @MessageBody(new ZodValidationPipe(joinRoomInput)) dto: { code: string; displayName: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<JoinAck> {
    const roomCode = dto.code;

    // If this socket already joined a room (e.g. a reconnect that raced with
    // an earlier joinRoom, or a client bug), leave the old one cleanly first
    // so transports/producers from the previous room don't leak.
    //
    // cleanupSocket can throw if a close chain misbehaves — same shape of bug
    // we handle in handleDisconnect. We catch here so the new room still
    // joins (the mediasoup state will be cleaned up on the eventual
    // handleDisconnect), but we log it so the operator can see the old room
    // left behind with dirty media state instead of silently reusing it.
    const previousRoom = socket.data.room as string | undefined;
    if (previousRoom && previousRoom !== roomCode) {
      void socket.leave(previousRoom);
      try {
        this.mediasoup.cleanupSocket(socket.id);
      } catch (err) {
        this.logger.error(
          `mediasoup cleanupSocket(${socket.id}) failed rejoining from room=${previousRoom} to room=${roomCode}`,
          (err as Error)?.stack ?? String(err),
        );
      }
    }

    void socket.join(roomCode);
    socket.data.room = roomCode;

    const user = socket.data.user as SessionUser;
    // `displayName` is already stripped (control chars, angle brackets, no
    // HTML) and capped to 50 by the Zod pipe — safe to broadcast verbatim.
    const name = dto.displayName || user.name || user.loginKey;
    socket.data.displayName = name;

    // Existing members, BEFORE this join is announced — the joiner needs this
    // to render tiles for people who were already in the room.
    const existingSockets = await this.server.in(roomCode).fetchSockets();
    const peers: RoomJoinData[] = existingSockets
      .filter((s) => s.id !== socket.id)
      .map((s) => new RoomJoinData(
        s.id,
        (s.data.displayName as string | undefined) ?? s.data.user?.name ?? s.data.user?.loginKey ?? 'Guest',
        s.data.user?.loginKey,
      ));

    const count = existingSockets.length;
    // Admin = the room creator. Compare the live socket's loginKey against the
    // room hash's hostParticipantId — the exact same comparison HostGuard uses
    // to authorize admin:* commands, so the UI flag and the wire enforcement can
    // never disagree.
    const record = await this.redisStore.get(roomCode).catch(() => null);
    const isAdmin = Boolean(record && record.hostParticipantId === user.loginKey);

    socket.to(roomCode).emit('joinedRoom', [new RoomJoinData(socket.id, name, user.loginKey)]);

    // On entry, tell EVERYONE (joiner included) the room's current lock state
    // for all three kinds — the client rebuilds its per-kind lock map from
    // these `lockState` events, so locks survive a re-entry and a late joiner
    // sees them. Emit every kind (empty lists included) so joining a different
    // room resets the client's map instead of carrying stale locks over.
    const lockState = await this.locks.listFor(roomCode).catch(() => new Map<string, LockKind[]>());
    for (const kind of ['mic', 'cam', 'screen'] as const) {
      const locked: string[] = [];
      for (const [lk, kinds] of lockState) if (kinds.includes(kind)) locked.push(lk);
      this.server?.in(roomCode).emit('lockState', { kind, loginKeys: locked });
    }

    // Lazily create this room's mediasoup router (and its WebRtcServer) now
    // that the socket is confirmed a member. Fetch this room's chat history
    // in parallel with router creation — both are independent. The joiner
    // needs both in the ack: rtpCapabilities for createTransport, and the
    // conversation history to render on first entry.
    const [router, chat] = await Promise.all([
      this.mediasoup.getOrCreateRouter(roomCode),
      this.chat.getMessages(roomCode),
    ]);
    const existingProducers = this.mediasoup.getExistingProducers(roomCode, socket.id);

    return {
      id: socket.id,
      name,
      count,
      isAdmin,
      rtpCapabilities: router.rtpCapabilities,
      peers,
      existingProducers,
      chat,
    };
  }

  @SubscribeMessage('leaveRoom')
  async handleLeave(@ConnectedSocket() socket: Socket): Promise<{ ok: true }> {
    await this.handleDisconnect(socket);
    return { ok: true };
  }

  async handleDisconnect(socket: Socket): Promise<void> {
    // Always clean up mediasoup state for this socket, even if it never
    // successfully joined a room (e.g. failed RedisGuard, or disconnected
    // mid-join) — createTransport/produce could theoretically have run
    // under InRoomGuard in an edge case, and transports hold real OS
    // resources (UDP sockets) that must not leak.
    const room = socket.data.room as string | undefined;

    // cleanupSocket is synchronous (it only closes local mediasoup objects)
    // but can THROW if a close chain misbehaves. We catch here (not in the
    // service, which is now transparent) so the gateway controls what happens
    // next: log with context, then STILL announce leftRoom so the room
    // reconciles its peer list. We deliberately do NOT change the wire
    // payload of `leftRoom` (the client reads it as a raw socket id), so the
    // "cleanup was dirty" state is visible in the server log, not on the
    // wire. If we want to surface it to the room later, that's a separate
    // feature (new event or a flag) not a wire shape change.
    try {
      this.mediasoup.cleanupSocket(socket.id);
    } catch (err) {
      this.logger.error(
        `mediasoup cleanupSocket(${socket.id}) failed in room=${room ?? 'none'}`,
        (err as Error)?.stack ?? String(err),
      );
    }

    // Drop this socket's rate-limit bucket — it's gone now. (Run even if the
    // mediasoup close chain threw, so a bad socket does not leak a bucket.)
    this.rateLimiter.release(socket.id);

    if (!room) return;
    socket.data.room = undefined;
    void socket.leave(room);

    // Notify the remaining sockets of the new headcount. The socket IS gone;
    // the mediasoup close chain failing does not change that.
    socket.to(room).emit('leftRoom', socket.id);

    // If the room is now empty, destroy the router + WebSocket for it.
    return this.server.in(room).fetchSockets().then((remaining) => {
      this.mediasoup.cleanupRoomIfEmpty(room, remaining.length);
    });
  }

  afterInit() {
    // Auth runs once per socket, before any `@SubscribeMessage` handler on
    // this namespace — including the ones declared in ChatGateway and
    // MediasoupGateway — sees the socket. If the socket is missing a token
    // (connect_error path) or its JWT is invalid, it is rejected here and
    // never reaches a handler.
    this.server.use(async (socket: Socket, next) => {
      const token = this.auth.getToken(socket);
      if (!token) {
        next(new Error('Missing token'));
        return;
      }
      const result = await this.auth.verify(token);
      if (!result) {
        next(new Error('Log in error'));
        return;
      }
      socket.data.user = result;
      next();
    });
  }
}
