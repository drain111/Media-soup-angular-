import {
  WebSocketGateway,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import type { Socket } from 'socket.io';
import { UseGuards, HttpException } from '@nestjs/common';
import { InRoomGuard } from '../guards/in-room.guard.js';
import { type SessionUser, ZodValidationPipe, stripText } from '@mediasoup/shared';
import { ChatStore } from '../services/chat-store.service.js';
import { RateLimiterService } from '../services/rate-limiter.service.js';
import { chatSendSchema, type ChatMessage } from '../schemas/chat.schema.js';

/**
 * Owns the `chat:send` event on the wire and the per-socket rate limit that
 * protects the room from a single spammy sender.
 *
 * The socket is guaranteed to be joined to a room by this point — InRoomGuard
 * throws if it isn't, and RoomGateway.handleDisconnect cleans up the moment
 * the socket disconnects. So by the time we get here: the socket has a valid
 * `socket.data.room` and a valid `socket.data.user`. The rate limiter uses
 * `socket.id` as its key.
 */
@WebSocketGateway()
export class ChatGateway {
  constructor(
    private readonly chat: ChatStore,
    private readonly rateLimiter: RateLimiterService,
  ) {}

  @UseGuards(InRoomGuard)
  @SubscribeMessage('chat:send')
  async handleChat(
    @MessageBody(new ZodValidationPipe(chatSendSchema)) dto: { text: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<ChatMessage> {
    // Rate-limit per socket BEFORE persisting. A single joined socket must
    // not be able to spam the room (Zod caps message length, not frequency).
    // The 429 body carries a retryAfterMs hint a well-behaved client uses to
    // back off instead of hammering the same rate again.
    const limit = this.rateLimiter.consume(socket.id);
    if (!limit.allowed) {
      throw new HttpException(
        { message: 'Chat rate limit exceeded', retryAfterMs: limit.retryAfterMs },
        429,
      );
    }

    const room = socket.data.room as string;
    const sender = socket.data.user as SessionUser;
    // `dto.text` is already sanitized + shaped by the Zod pipe.
    // `socket.data.displayName` was stripped at join time (joinRoom Zod pipe
    // in RoomGateway), and `sender.name` came from the session token.
    // Defense-in-depth: strip again before broadcasting, in case any path
    // populated `displayName` outside the join pipeline.
    //we also can't pass this into another zod pipe because, 1 it would be wasteful as said it was passed before 
    // 2 it's inside the socket object, we would have to pass the whole Socket object, and only do some? validation on it?
    //this is shorter
    const rawName =
      (socket.data.displayName as string | undefined) ??
      ((sender.name ?? '') || sender.loginKey);
    const name = stripText(rawName) || 'Guest';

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
}
