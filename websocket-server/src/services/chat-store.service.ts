import { Injectable } from '@nestjs/common';
import { RedisRoomStore } from './redis-room-store.service.js';
import { getRedisNamespace, REDIS_SESSION_TTL_SECONDS } from '@mediasoup/shared';
import { type ChatMessage } from '../schemas/chat.schema.js';

const NAMESPACE = getRedisNamespace();
const CHAT_LIST_PREFIX = `${NAMESPACE}chat:`;
const ROOM_HASH_PREFIX = `${NAMESPACE}room:`;
// Rolling window: a late joiner still gets context but old chatter doesn't
// pile up in Redis.
const MAX_MESSAGES = 200;

/**
 * Chat domain logic: decides *what* to store (the message shape, the key
 * layout, the cap, the TTL policy) and delegates the *how* to
 * `RedisRoomStore`'s generic list primitives. Swap Redis for RedisOM later
 * and only the transport file changes.
 */
@Injectable()
export class ChatStore {
  
  constructor(private readonly redis: RedisRoomStore) {}

  async addMessage(code: string, msg: ChatMessage): Promise<void> {
    // Live for exactly as long as the room itself: read the room hash's
    // remaining TTL and apply it to the chat list.
    const ttl = await this.redis.ttlSeconds(`${ROOM_HASH_PREFIX}${code}`);
    await this.redis.appendToKeyList(
      `${CHAT_LIST_PREFIX}${code}`,
      JSON.stringify(msg),
      { maxLen: MAX_MESSAGES, ttlSeconds: ttl > 0 ? ttl : REDIS_SESSION_TTL_SECONDS },
    );
  }

  /** Full history for a room, oldest first. */
  async getMessages(code: string): Promise<ChatMessage[]> {
    const raw = await this.redis.readAsList(`${CHAT_LIST_PREFIX}${code}`);
    const out: ChatMessage[] = [];
    for (const s of raw) {
      try {
        const parsed = JSON.parse(s) as ChatMessage;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.text === 'string') out.push(parsed);
      } catch {
        // skip a corrupt entry rather than breaking the whole history
      }
    }
    return out;
  }
}
