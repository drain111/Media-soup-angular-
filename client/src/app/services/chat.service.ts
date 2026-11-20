import { Injectable, OnDestroy, effect, inject, signal } from '@angular/core';
import { CallWsService, ChatMessage } from './call-ws.service.js';
import { sanitizeChatText } from '../utils/sanitize-chat.js';

const MAX_CLIENT_MESSAGES = 500;

/**
 * Validate + clean a single incoming message before it is trusted anywhere
 * (rendered, de-duped, kept). Returns null for anything malformed so the
 * caller can drop it. Mirrors the server-side sanitizer: even if a rogue
 * backend forwards malicious payloads, they arrive as plain text here.
 */
function normalize(message: unknown): ChatMessage | null {
  if (typeof message !== 'object' || message === null) return null;
  const raw: Record<string, unknown> = message as Record<string, unknown>;
  const id: unknown = raw['id'];
  const authorId: unknown = raw['authorId'];
  const name: unknown = raw['name'];
  const rawTs: unknown = raw['ts'];
  if (typeof id !== 'string' || !id) return null;
  const text = sanitizeChatText(raw['text']);
  if (!text) return null;
  return {
    id,
    authorId: typeof authorId === 'string' ? authorId : '',
    name: sanitizeChatText(name) || 'Guest',
    text,
    ts: typeof rawTs === 'number' && Number.isFinite(rawTs) ? rawTs : Date.now(),
  };
}

/**
 * Owns the client-side chat. It mirrors the room history carried in each
 * joinRoom ack (so reconnects repopulate it) and appends live broadcasts,
 * de-duped by id so a message can't appear twice from the ack + broadcast path.
 */
@Injectable({ providedIn: 'root' })
export class ChatService implements OnDestroy {
  private readonly ws = inject(CallWsService);

  /** Live chat transcript, oldest first. Drives the in-call chat panel. */
  readonly messages = signal<ChatMessage[]>([]);

  constructor() {
    // Every new joinRoom ack (initial join OR an auto-reconnect) is the
    // authoritative history snapshot for this room — replace, don't append,
    // so a re-join into a different/empty room never shows stale messages.
    effect(() => {
      const ack = this.ws.chat();
      this.messages.set(ack.map(normalize).filter((m): m is ChatMessage => m !== null));
    });

    // Live messages from *other* participants. CallWsService owns the socket
    // (and is the only thing that knows when it is created or re-created on
    // reconnect) and dispatches `chat:message` to this slot when it arrives.
    // This is the same callback pattern the codebase already uses for
    // `onRejoined`: the socket-owning layer is responsible for wiring its own
    // socket events, and consumers just attach a handler — no effect needed,
    // and nothing to re-wire when a re-join replaces the socket.
    this.ws.onChatMessage = (m: unknown) => this.append(m);
  }

  ngOnDestroy(): void {
    this.ws.onChatMessage = null;
  }

  send(text: string): void {
    // Sanitize on the way out too, in case a future code path feeds a custom
    // (non-sanitized) backend.
    const clean = sanitizeChatText(text);
    if (!clean) return;
    const socket = this.ws.getSocket();
    if (!socket) return;
    // The server EXCLUDES the sender from the `chat:message` broadcast
    // (socket.to(room)), so our own message only returns to us as this ack.
    // Append it here — append() is de-duped by id, so we can never double-add.
    socket
      .emitWithAck('chat:send', { text: clean })
      .then((ack: unknown) => {
        if (ack && typeof ack === 'object' && 'id' in ack) this.append(ack);
      })
      .catch((err) => console.error('Failed to send chat message', err));
  }

  isMine(message: ChatMessage): boolean {
    return message.authorId === this.ws.myId();
  }

  clear(): void {
    this.messages.set([]);
  }

  private append(message: unknown): void {
    const normalized = normalize(message);
    if (!normalized) return;
    this.messages.update((current) => {
      if (current.some((m) => m.id === normalized.id)) return current;
      const next = [...current, normalized];
      return next.length > MAX_CLIENT_MESSAGES ? next.slice(-MAX_CLIENT_MESSAGES) : next;
    });
  }
}
