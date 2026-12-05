import {
  Component,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { SlicePipe, UpperCasePipe } from '@angular/common';
import { AuthProvidersService } from '../../../services/auth-providers.service';
import { CallService } from '../../../services/call.service';
import { CallMediaService, RemotePeer } from '../../../services/call-media.service';
import { SocketGatewayService } from '../../../services/socket.gateway.service';
import { CallChatPanelComponent } from '../chat/call-chat-panel';
import type { LockKind } from '../../../models/call.model';

/**
 * In-call view: self tile, remote peer tiles, controls.
 * Chat is delegated to `CallChatPanelComponent`.
 * Toggles (mute / camera) are requested via `output` — the View drives
 * `CallMediaService`. Leave is the same.
 *
 * Admin moderation (host-only): the component talks directly to the
 * `SocketGatewayService`'s admin:* commands. The server is authoritative —
 * these buttons are hidden for non-hosts and every command re-checks the
 * host on the server.
 */
@Component({
  selector: 'app-call-in-call',
  standalone: true,
  imports: [SlicePipe, UpperCasePipe, CallChatPanelComponent],
  templateUrl: './call-in-call.html',
    styleUrl: './call-in-call.css',

})
export class CallInCallComponent {
  readonly auth = inject(AuthProvidersService);
  private readonly call = inject(CallService);
  private readonly media = inject(CallMediaService);
  private readonly gateway = inject(SocketGatewayService);

  /** Parent's micOn / camOn signals. */
  readonly micOn = input.required<boolean>();
  readonly camOn = input.required<boolean>();
  readonly screenOn = input.required<boolean>();

  /** Fired when the user clicks Mute / Camera. */
  readonly toggleMute = output<void>();
  readonly toggleCamera = output<void>();
  /** Fired when the user clicks Share screen. */
  readonly toggleScreenShare = output<void>();
  /** Fired when the user clicks Leave. */
  readonly leave = output<void>();
  /** Fired when the room is deleted by the host (client should navigate home). */
  readonly roomDeleted = output<void>();

  // Re-exposed for template use.
  readonly peers = this.call.peers;
  readonly connected = this.call.connected;
  readonly myId = this.call.myId;
  readonly isAdmin = this.call.isAdmin;

  /** Two-tap confirm for the destructive "Delete room" action. */
  readonly confirmDelete = signal(false);
  /** Inline invite input (admin toolbar). */
  readonly inviteInput = signal('');
  /** Last admin error message (e.g. a non-host tried an admin command). */
  readonly adminError = signal<string | null>(null);
  /** Per-kind set of locked loginKeys — owned by CallService (bridged from the
   *  server's authoritative `lockState` broadcasts). */
  readonly locks = this.call.locks;

  onLeave(): void {
    this.leave.emit();
  }

  mediaFor(socketId: string): RemotePeer | undefined {
    return this.media.remotePeers().find((p) => p.socketId === socketId);
  }

  /** Look up the remote peer's stream for the self + remote tiles' `[srcObject]` bindings. */
  streamFor(socketId: string): MediaStream | null {
    if (socketId === this.myId()) return this.media.localPreviewStream() ?? null;
    return this.media.remotePeers().find((p) => p.socketId === socketId)?.stream ?? null;
  }

  /** The local screen-share preview (the sharer's own second tile). */
  localScreenStream(): MediaStream | null {
    if (!this.screenOn()) return null;
    return this.media.localScreenStreamPreview();
  }

  /** Enter/exit native fullscreen on a remote screen-share tile by element id. */
  toggleScreenFullscreen(id: string): void {
    const video = document.getElementById(id) as HTMLVideoElement | null;
    if (!video) return;
    if (document.fullscreenElement === video) {
      void document.exitFullscreen?.();
    } else {
      void video.requestFullscreen?.();
    }
  }

  // ---- admin moderation -------------------------------------------------

  /** Per-peer admin command wrapper. `kind`: 'mic' | 'cam' | 'screen' | 'kick'. */
  async adminPeerAction(loginKey: string, kind: 'mic' | 'cam' | 'screen' | 'kick'): Promise<void> {
    this.adminError.set(null);
    try {
      if (kind === 'kick') {
        await this.gateway.adminKick({ loginKey });
        return;
      }
      await this.gateway.adminToggleLock({ kind, scope: 'peer', loginKey });
    } catch (err) {
      this.adminError.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Toggle the two-tap delete-room confirm. */
  onConfirmDelete(): void {
    if (!this.confirmDelete()) {
      this.confirmDelete.set(true);
      return;
    }
    void this.gateway
      .adminDeleteRoom()
      .then(() => this.roomDeleted.emit())
      .catch((err) => this.adminError.set(err instanceof Error ? err.message : String(err)));
    this.confirmDelete.set(false);
  }

  onAddInvite(): void {
    const keys = this.inviteInput()
      .split(/[\s,;]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (!keys.length) return;
    this.adminError.set(null);
    void this.gateway
      .adminInvite({ loginKeys: keys })
      .then(() => this.inviteInput.set(''))
      .catch((err) => this.adminError.set(err instanceof Error ? err.message : String(err)));
  }

  /**
   * The room-wide moderation buttons SET (not flip) the lock for everyone
   * except the host: Mute all mutes all others, Cam off all cam-offs all
   * others, Screen off all screen-offs all others — and the matching
   * "on-all" buttons (Unmute all / Cam on all / Screen on all) unlock all
   * others. They call the dedicated setter endpoints —
   * `admin:toggleLock` with `scope: 'all'` would FLIP each target, so from a
   * mixed state (one peer already muted) it would unmute that peer instead of
   * locking them. The server broadcasts the final per-kind state, which
   * CallService's bridge applies to `locks` for everyone.
   */
  onAdminAll(kind: LockKind, action: 'on' | 'off'): void {
    this.adminError.set(null);
    const all =
      kind === 'mic'
        ? action === 'off'
          ? this.gateway.adminMuteAll()
          : this.gateway.adminUnmuteAll()
        : kind === 'cam'
          ? action === 'off'
            ? this.gateway.adminCamOffAll()
            : this.gateway.adminCamOnAll()
          : action === 'off'
            ? this.gateway.adminScreenOffAll()
            : this.gateway.adminScreenOnAll();
    void all.catch((err) => this.adminError.set(err instanceof Error ? err.message : String(err)));
  }
}