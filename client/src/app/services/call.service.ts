import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { Subscription } from 'rxjs';
import {
  ChatMessage,
  JoinAck,
  JoinState,
  ServerPeerInfo,
} from '../models/call.model';
import { SocketGatewayService } from './socket.gateway.service';

/**
 * Room state (the "Model" in Model-View-Component). Bridges from the
 * Gateway's typed streams into the room's reactive signals:
 *
 * - `joinedAck()` (every ack) drives the room snapshot: peers, connected,
 *   myId, rtpCapabilities, existingProducers.
 * - `rejoined` (2nd+ acks) signals the media layer to rebuild against the
 *   new server-side socket.
 * - `joinedRoom` / `leftRoom` events reconcile the live peer list.
 *
 * Media + Chat each depend on the Gateway (typed) and on *this* for their
 * state — they do not depend on each other.
 */
@Injectable({ providedIn: 'root' })
export class CallService implements OnDestroy {
  private readonly gateway = inject(SocketGatewayService);
  private readonly subs = new Subscription();

  readonly state = signal<JoinState>('disconnected');
  readonly peers = signal<ServerPeerInfo[]>([]);
  readonly errorMsg = signal<string | null>(null);
  readonly myId = signal<string>('');
  readonly rtpCapabilities = signal<object | null>(null);
  readonly connected = signal(0);
  readonly existingProducers = signal<Record<string, unknown>[]>([]);
  /** Room chat history — mirrored from the joinRoom ack. */
  readonly chat = signal<ChatMessage[]>([]);

  constructor() {
    // Bridge: every JoinAck → room snapshot (peers, count, myId, caps, producers, chat history)
    const joinedSub = this.gateway.joinedAck.subscribe((ack: JoinAck) => {
      if (ack?.id) this.myId.set(ack.id);
      if (ack?.rtpCapabilities) this.rtpCapabilities.set(ack.rtpCapabilities);
      this.peers.set(ack.peers ?? []);
      this.connected.set(ack.count);
      this.existingProducers.set(ack.existingProducers ?? []);
      this.chat.set(ack.chat ?? []);
      this.state.set('joined');
      this.errorMsg.set(null);
    });
    this.subs.add(joinedSub);

    // Bridge: live `joinedRoom` events add the new peer to the list.
    const joinedRoomSub = this.gateway.joinedRoom$.subscribe(
      (newPeers: ServerPeerInfo[]) => {
        if (newPeers.some((p) => p.id)) {
          this.peers.update((current) => [
            ...current,
            ...newPeers.filter((p) => !current.some((c) => c.id === p.id)),
          ]);
          this.connected.update((c) => c + newPeers.filter((p) => p.id).length);
        }
      },
    );
    this.subs.add(joinedRoomSub);

    // Bridge: live `leftRoom` events remove the leaving peer.
    const leftRoomSub = this.gateway.leftRoom$.subscribe((leavingId: string) => {
      const id = String(leavingId);
      const existed = this.peers().some((p) => p.id === id);
      if (existed) {
        this.peers.update((current) => current.filter((p) => p.id !== id));
        this.connected.update((c) => Math.max(0, c - 1));
      }
    });
    this.subs.add(leftRoomSub);

    // Bridge: a failed re-join during an auto-reconnect should drop the user
    // to the error state exactly like a first-join failure does — otherwise
    // the in-call view would just stay on screen with no feedback.
    const rejoinErrorSub = this.gateway.rejoinError$.subscribe((err: Error) => {
      this.fail(err.message || 'Reconnect failed.');
    });
    this.subs.add(rejoinErrorSub);
  }

  // CallService is the single source of truth for room *state* (peers,
  // count, myId, caps, producers, chat, errorMsg). `CallChatService`
  // additionally consumes the live `chatMessage` broadcast via this class —
  // it uses the call's identity (`myId`) and the room history (`chat`)
  // anyway, so it belongs on the room-state bridge rather than reaching
  // across to the gateway.
  /** Live `chat:message` events (consumed by CallChatService). */
  readonly chatMessage = this.gateway.chatMessage$;

  /** Look up a peer's display name by socket id. */
  peerName(socketId: string): string {
    return this.peers().find((p) => p.id === socketId)?.name ?? 'Guest';
  }

  /** Join a room. Updates the snapshot on success, records an error on failure. */
  async joinRoom(code: string, displayName: string): Promise<{ ok: boolean; ack?: JoinAck }> {
    this.resetState();
    this.state.set('connecting');
    try {
      const ack = await this.gateway.connect(code, displayName);
      return { ok: true, ack };
    } catch (err) {
      this.fail(err instanceof Error ? err.message : String(err));
      return { ok: false };
    }
  }

  /** Leave the room. Idempotent. */
  leaveRoom(): void {
    this.gateway.leaveRoom();
    this.resetState();
  }

  /** Reset all room state (used by the access layer and page destroy). */
  reset(): void {
    this.resetState();
  }

  /** Releases the gateway bridges. Idempotent — safe to call twice. */
  ngOnDestroy(): void {
    this.subs.unsubscribe();
  }

  private resetState(): void {
    this.state.set('disconnected');
    this.peers.set([]);
    this.errorMsg.set(null);
    this.myId.set('');
    this.rtpCapabilities.set(null);
    this.connected.set(0);
    this.existingProducers.set([]);
    this.chat.set([]);
  }

  private fail(message: string): void {
    this.gateway.disconnect();
    this.state.set('fail');
    this.connected.set(0);
    this.errorMsg.set(message);
  }
}
