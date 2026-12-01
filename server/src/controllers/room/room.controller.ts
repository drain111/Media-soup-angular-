import { Body, Controller, Post, Get, UseGuards, Logger, Param, GoneException, ServiceUnavailableException, NotFoundException, ForbiddenException } from '@nestjs/common';
import { generateRoomCode, ZodValidationPipe, REDIS_SESSION_TTL_SECONDS } from '@mediasoup/shared';
import { RedisSessionStore } from '../../services/redis-store.service.js';
import { SessionGuard } from '../../guards/session.guard.js';
import { CurrentUser } from '../../guards/current-user.decorator.js';
import type { SessionUser } from '../../domain/session-user.js';
import { createRoomSchema, type CreateRoomInput } from '../../schemas/create-room.schema.js';

export const CREATE_ROOM_RETRIES = 5;

@Controller('rooms')
export class RoomController {
  private logger = new Logger(RoomController.name);

  constructor(readonly redis: RedisSessionStore) {}

  @Post()
  @UseGuards(SessionGuard)
  async createRoom(
    @CurrentUser() user: SessionUser,
    @Body(new ZodValidationPipe(createRoomSchema)) dto: CreateRoomInput,
  ): Promise<{ code: string }> {
    // Atomic race-free create: tryCreate is a SET NX. Two simultaneous creators
    // of the SAME random 6-char code now cannot both win — the loser gets
    // `false` and retries with a fresh code instead of overwriting the winner
    // with HSET. (Before this, the old `get` → `create` was a check-then-act
    // race: a collision silently re-hosted the other user's room.)
    for (let attemptNum = 0; attemptNum < CREATE_ROOM_RETRIES; attemptNum++) {
      const code = generateRoomCode();
      const sessionId = `${user.id}@${crypto.randomUUID()}`;
      const expiresAt = Math.floor(Date.now() / 1000) + REDIS_SESSION_TTL_SECONDS;
      const ok = await this.redis.create(
        sessionId,
        { code, hostParticipantId: user.loginKey, expiresAt, roomName: dto.roomName },
        dto.loginKeys,
        REDIS_SESSION_TTL_SECONDS,
      );
      if (ok) return { code };
      // Code was already claimed by a concurrent creator — regenerate.
    }

    throw new ServiceUnavailableException(`Could not create room after ${CREATE_ROOM_RETRIES} tries`);
  }

  @Get(':code')
  @UseGuards(SessionGuard)
  async checkRoomAccess(
    @Param('code') code: string,
    @CurrentUser() user: SessionUser,
  ): Promise<{ allowed: boolean; roomName?: string }> {
    const access = await this.redis.hasInvite(user.loginKey, code);

    if (!access.allowed) {
      if (access.reason === 'unknown') throw new NotFoundException('Room not found');
      if (access.reason === 'expired') throw new GoneException('Room expired'); // 410
      throw new ForbiddenException('Not invited to this session');
    }
    return { allowed: true, roomName: access.roomName };
  }
}
