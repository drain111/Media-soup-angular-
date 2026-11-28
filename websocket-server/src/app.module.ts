import { Module } from '@nestjs/common';
import { RoomGateway } from './gateways/room.gateway.js';
import { ChatGateway } from './gateways/chat.gateway.js';
import { MediasoupGateway } from './gateways/mediasoup.gateway.js';
import { AuthGuard } from './guards/auth.guard.js';
import { InRoomGuard } from './guards/in-room.guard.js';
import { RedisGuard } from './guards/redis.guard.js';
import { RedisRoomStore } from './services/redis-room-store.service.js';
import { ChatStore } from './services/chat-store.service.js';
import { RateLimiterService } from './services/rate-limiter.service.js';
import { MediasoupRegistryService } from './services/mediasoup/mediasoup-registry.service.js';
import { MediasoupService } from './services/mediasoup/mediasoup.service.js';

@Module({
  imports: [],
  controllers: [],
  providers: [
    RoomGateway,
    ChatGateway,
    MediasoupGateway,
    AuthGuard,
    InRoomGuard,
    RedisGuard,
    RedisRoomStore,
    ChatStore,
    RateLimiterService,
    MediasoupRegistryService,
    MediasoupService,
  ],
})
export class AppModule {}
