import { BadRequestException, CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { Socket } from 'socket.io';
import { SessionUser } from '../domain/session-user.js';

/**
 * For mediasoup handlers. Checks that the calling socket has already run
 * `joinRoom` (i.e. `socket.data.room` is set by `handleJoin`).
 *
 * The existing `RedisGuard` cannot be reused here — it reads the room code
 * from `@MessageBody()`, which on these handlers is a DTO, not a string, so
 * `canActivate` would `BadRequestException('Missing room code')` before it
 * ever sees the user. This guard does the same authorization boundary check
 * at the socket level instead.
 */
@Injectable()
export class InRoomGuard implements CanActivate {
    canActivate(context: ExecutionContext): boolean {
        const ws = context.switchToWs();
        const socket = ws.getClient() as Socket;
        const user = socket.data?.user as SessionUser | undefined;
        if (!user?.id) throw new ForbiddenException('Not authenticated');
        const room = socket.data?.room;
        if (typeof room !== 'string' || !room) {
            throw new BadRequestException('Not joined to a room (run joinRoom first)');
        }
        return true;
    }
}
