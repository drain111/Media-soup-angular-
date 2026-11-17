import { Module } from '@nestjs/common';
import { AppGateway } from './app.gateway.js';
import { AuthGuard } from './guards/auth.guard.js';
import { InRoomGuard } from './guards/in-room.guard.js';
import { RedisGuard } from './guards/redis.guard.js';
import { RedisRoomStore } from './service/redis-room-store.service.js';
import { MediasoupRegistryService } from './services/mediasoup/mediasoup-registry.service.js';
import { MediasoupService } from './services/mediasoup/mediasoup.service.js';

@Module({
  imports: [],
  controllers: [],
  providers: [AppGateway, AuthGuard, InRoomGuard, RedisGuard, RedisRoomStore, MediasoupRegistryService, MediasoupService],
})
export class AppModule {}
