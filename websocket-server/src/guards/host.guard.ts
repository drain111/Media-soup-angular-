import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { Socket } from 'socket.io';
import { type SessionUser } from '@mediasoup/shared';
import { RedisRoomStore } from '../services/redis-room-store.service.js';

/**
 * For the admin:* events. Allows only the room's creator — derived by
 * comparing the calling socket's `loginKey` against the room hash's
 * `hostParticipantId`. Deliberately does NOT require the caller to still be
 * in the room (an admin identified by loginKey keeps their authority even if
 * their socket dropped mid-action), but it DOES require a room code to be
 * bound to the socket, matching InRoomGuard's shape.
 */
@Injectable()
export class HostGuard implements CanActivate {
  constructor(private readonly redisStore: RedisRoomStore) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const ws = context.switchToWs();
    const socket = ws.getClient() as Socket;
    const user = socket.data?.user as SessionUser | undefined;
    if (!user?.loginKey) throw new ForbiddenException('Not authenticated');

    const room = socket.data?.room;
    if (typeof room !== 'string' || !room) {
      throw new BadRequestException('Not joined to a room (run joinRoom first)');
    }

    const record = await this.redisStore.get(room);
    if (!record) throw new BadRequestException('Room not found');
    if (user.loginKey !== record.hostParticipantId) {
      throw new ForbiddenException('Only the room host may perform this action');
    }
    return true;
  }
}