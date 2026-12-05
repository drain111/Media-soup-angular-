import { Module } from '@nestjs/common';
import { RoomGateway } from './gateways/room.gateway.js';
import { ChatGateway } from './gateways/chat.gateway.js';
import { MediasoupGateway } from './gateways/mediasoup.gateway.js';
import { AdminGateway } from './gateways/admin.gateway.js';
import { AuthGuard } from './guards/auth.guard.js';
import { InRoomGuard } from './guards/in-room.guard.js';
import { RedisGuard } from './guards/redis.guard.js';
import { HostGuard } from './guards/host.guard.js';
import { RedisRoomStore } from './services/redis-room-store.service.js';
import { ChatStore } from './services/chat-store.service.js';
import { RateLimiterService } from './services/rate-limiter.service.js';
import { RoomLocksService } from './services/room-locks.service.js';
import { AdminService, ROOM_GATEWAY_DISCONNECT } from './services/admin.service.js';
import { MediasoupRegistryService } from './services/mediasoup/mediasoup-registry.service.js';
import { MediasoupService } from './services/mediasoup/mediasoup.service.js';

@Module({
  imports: [],
  controllers: [],
  providers: [
    RoomGateway,
    ChatGateway,
    MediasoupGateway,
    AdminGateway,
    AuthGuard,
    InRoomGuard,
    RedisGuard,
    HostGuard,
    RedisRoomStore,
    ChatStore,
    RateLimiterService,
    RoomLocksService,
    AdminService,
    MediasoupRegistryService,
    MediasoupService,
    {
      provide: ROOM_GATEWAY_DISCONNECT,
      useFactory: (roomGateway: RoomGateway) => (socket: import('socket.io').Socket) => roomGateway.handleDisconnect(socket),
      inject: [RoomGateway],
    },
  ],
})
export class AppModule {}