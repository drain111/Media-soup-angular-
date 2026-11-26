import { Injectable, OnDestroy, inject, effect, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import { sanitizeChatText } from '../utils/sanitize-chat';
import { ChatMessage } from '../models/call.model';
import { CallService } from './call.service';
import { SocketGatewayService } from './socket.gateway.service';

const MAX_CLIENT_MESSAGES = 500;
/**
 * Validate + clean a single incoming message. Returns null for malformed input.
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
 * Owns the client-side chat transcript. Subscribes to the gateway's
 * `chatMessage` stream (live broadcasts) and `joined` ack (history
 * snapshot on join / re-join). Send via the gateway's typed `sendChat`.
 *
 * `ngOnDestroy` releases the live subscription so the service is easy to
 * instantiate + dispose in tests. In practice it is a root singleton, but
 * wiring it up keeps the service hygienic.
 */
@Injectable({ providedIn: 'root' })
export class CallChatService implements OnDestroy {
  private readonly call = inject(CallService);
  private readonly gateway = inject(SocketGatewayService);
  private readonly subs = new Subscription();

  /** Live chat transcript, oldest first. */
  readonly messages = signal<ChatMessage[]>([]);

  constructor() {
    // Seed the transcript from the authoritative room chat history (from
    // each join/re-join ack). Live messages land via `append()`; this only
    // tracks the snapshot, so it must not overwrite live appends.
    effect(() => {
      const ack = this.call.chat();
      const history = ack.map(normalize).filter((m): m is ChatMessage => m !== null);
      this.messages.update((current) => {
        const historyIds = new Set(history.map((m) => m.id));
        const extra = current.filter((m) => !historyIds.has(m.id));
        return [...history, ...extra];
      });
    });

    // Live broadcasts from other participants. Tracked with a plain RxJS
    // `Subscription` so `ngOnDestroy` can unsubscribe (root singleton in
    // practice; this keeps the service testable).
    this.subs.add(
      this.call.chatMessage.subscribe((m: ChatMessage) => {
        this.append(m);
      }),
    );
  }

  ngOnDestroy(): void {
    this.subs.unsubscribe();
  }

  send(text: string): void {
    const clean = sanitizeChatText(text);
    if (!clean) return;
    void this.gateway
      .sendChat({ text: clean })
      .then((ack) => {
        if (ack && typeof ack === 'object' && 'id' in ack) {
          this.append(ack);
        }
      })
      .catch((err) => console.error('Failed to send chat message', err));
  }

  isMine(message: ChatMessage): boolean {
    return message.authorId === this.call.myId();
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
