import { WebSocketGateway, WebSocketServer, OnGatewayInit, OnGatewayDisconnect, SubscribeMessage, MessageBody, ConnectedSocket } from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import type { RouterRtpCapabilities } from 'mediasoup/types';
import { AuthGuard } from './guards/auth.guard.js';
import { InRoomGuard } from './guards/in-room.guard.js';
import { Logger, UseGuards, UsePipes } from '@nestjs/common';
import { RedisGuard } from './guards/redis.guard.js';
import { JoinRoomDto, RoomJoinData } from './dto/roomJoin.dto.js';
import { SessionUser } from './domain/session-user.js';
import { CreateTransportDto, ConnectTransportDto } from './dto/mediasoup/transport.dto.js';
import { ProduceDto } from './dto/mediasoup/produce.dto.js';
import { CanConsumeDto, ConsumeDto } from './dto/mediasoup/consume.dto.js';
import { PauseResumeDto } from './dto/mediasoup/pause.dto.js';
import { ResumeConsumerDto } from './dto/mediasoup/resume-consumer.dto.js';
import { MediasoupService } from './services/mediasoup/mediasoup.service.js';
import { ChatStore } from './service/chat-store.service.js';
import { ZodValidationPipe } from './pipes/zod-validation.pipe.js';
import {  chatSendSchema, type ChatMessage } from './schemas/chat.schema.js';
type JoinAck = RoomJoinData & { count: number; rtpCapabilities: RouterRtpCapabilities; peers: RoomJoinData[], existingProducers: Record<string, unknown>[], chat: ChatMessage[] };

@WebSocketGateway()
export class AppGateway implements OnGatewayInit, OnGatewayDisconnect {
  constructor(
    private readonly auth: AuthGuard,
    private readonly mediasoup: MediasoupService,
    private readonly chat: ChatStore,
  ) {}

  private logger = new Logger(AppGateway.name);

  @WebSocketServer()
  server: Server;

  @UseGuards(RedisGuard)
  @SubscribeMessage('joinRoom')
  async handleJoin(
    @MessageBody() dto: JoinRoomDto,
    @ConnectedSocket() socket: Socket,
  ): Promise<JoinAck> {
    const roomCode = dto.code;

    // If this socket already joined a room (e.g. a reconnect that raced with
    // an earlier joinRoom, or a client bug), leave the old one cleanly first
    // so transports/producers from the previous room don't leak.
    const previousRoom = socket.data.room as string | undefined;
    if (previousRoom && previousRoom !== roomCode) {
      void socket.leave(previousRoom);
      this.mediasoup.cleanupSocket(socket.id);
    }

    void socket.join(roomCode);
    socket.data.room = roomCode;

    const user = socket.data.user as SessionUser;
    const name = dto.displayName.trim() || user.name || user.loginKey;
    socket.data.displayName = name; // remembered for future broadcasts (e.g. reconnection)

    // Existing members, BEFORE this join is announced — the joiner needs this
    // to render tiles for people who were already in the room.
    const existingSockets = await this.server.in(roomCode).fetchSockets();
    const peers: RoomJoinData[] = existingSockets
      .filter((s) => s.id !== socket.id)
      .map((s) => new RoomJoinData(s.id, (s.data.displayName as string | undefined) ?? s.data.user?.name ?? s.data.user?.loginKey ?? 'Guest'));

    const count = existingSockets.length;

    // Notify the rest of the room that someone joined, with their real name.
    socket.to(roomCode).emit('joinedRoom', [new RoomJoinData(socket.id, name)]);

    // Lazily create this room's mediasoup router (and its WebRtcServer) now
    // that the socket is confirmed a member. The client needs the router's
    // rtpCapabilities back in the ack before it can call createTransport.
    // Fetch this room's chat history while the router (and its WebRtcServer)
    // is created — both are independent, so run them in parallel. The joiner
    // needs the history to render the conversation on first entry.
    const [router, chat] = await Promise.all([
      this.mediasoup.getOrCreateRouter(roomCode),
      this.chat.getMessages(roomCode),
    ]);
    const existingProducers = this.mediasoup.getExistingProducers(roomCode, socket.id);
    // Ack carries id, name, headcount, rtpCapabilities and the existing
    // peer list back to the joiner in one call.
    return {
      id: socket.id,
      name,
      count,
      rtpCapabilities: router.rtpCapabilities,
      peers,
      existingProducers,
      chat,
    };
  }

  handleDisconnect(socket: Socket): Promise<void> | void {
    // Always clean up mediasoup state for this socket, even if it never
    // successfully joined a room (e.g. failed RedisGuard, or disconnected
    // mid-join) — createTransport/produce could theoretically have run
    // under InRoomGuard in an edge case, and transports hold real OS
    // resources (UDP sockets) that must not leak.
    const room = socket.data.room as string | undefined;

    this.mediasoup.cleanupSocket(socket.id);

    if (!room) return;
    socket.data.room = undefined;
    void socket.leave(room);
    // Notify the remaining sockets of the new headcount.
    socket.to(room).emit('leftRoom', socket.id);

    // If the room is now empty, destroy the router + WebSocket for it.
    // fetchSockets() reflects post-leave state.
    return this.server.in(room).fetchSockets().then((remaining) => {
      this.mediasoup.cleanupRoomIfEmpty(room, remaining.length);
    });
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('chat:send')
  async handleChat(
    @MessageBody(new ZodValidationPipe(chatSendSchema)) dto: { text: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<ChatMessage> {

    const room = socket.data.room as string;
    const sender = socket.data.user as SessionUser;
    // `dto.text` is already sanitized + shaped by the Zod pipe. The display
    // name is user-supplied too, so strip it here before storing.
    const name = ((socket.data.displayName as string | undefined) ?? sender.name ?? sender.loginKey).replace(/[<>]/g, '').replace(/\s+/g, ' ').trim() || 'Guest';
    const message: ChatMessage = {
      id: crypto.randomUUID(),
      authorId: socket.id,
      name,
      text: dto.text,
      ts: Date.now(),
    };
    // Persist first (survives for the room's TTL), then broadcast to the
    // rest of the room. The returning ack separately confirms to the sender
    // so they see their own message render too.
    await this.chat.addMessage(room, message);
    socket.to(room).emit('chat:message', message);

    return message;
  }

  // ---- mediasoup handlers (all RedisGuard / InRoomGuard: only joined sockets)

  @UseGuards(InRoomGuard)
  @SubscribeMessage('createTransport')
  handleCreateTransport(@ConnectedSocket() socket: Socket, @MessageBody() payload: CreateTransportDto) {
    return this.mediasoup.handleCreateTransport(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('produce')
  handleProduce(@ConnectedSocket() socket: Socket, @MessageBody() payload: ProduceDto) {
    return this.mediasoup.handleProduce(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('canConsume')
  handleCanConsume(@ConnectedSocket() socket: Socket, @MessageBody() payload: CanConsumeDto) {
    return this.mediasoup.handleCanConsume(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('consume')
  handleConsume(@ConnectedSocket() socket: Socket, @MessageBody() payload: ConsumeDto) {
    return this.mediasoup.handleConsume(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('connectTransport')
  handleConnectTransport(@ConnectedSocket() socket: Socket, @MessageBody() payload: ConnectTransportDto) {
    return this.mediasoup.handleConnectTransport(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('resumeConsumer')
  handleResumeConsumer(@ConnectedSocket() socket: Socket, @MessageBody() payload: ResumeConsumerDto) {
    return this.mediasoup.handleResumeConsumer(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('pauseResume')
  handlePauseResume(@ConnectedSocket() socket: Socket, @MessageBody() payload: PauseResumeDto) {
    return this.mediasoup.handlePauseResume(socket, payload);
  }

  @SubscribeMessage('leaveRoom')
  handleLeave(@ConnectedSocket() socket: Socket): void {
    this.handleDisconnect(socket);
  }

  afterInit() {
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
      socket.data.user = result; // single object, matches SessionUser
      next();
    });
  }
}