import {
  Component,
  inject,
  input,
  output,
} from '@angular/core';
import { SlicePipe, UpperCasePipe } from '@angular/common';
import { AuthProvidersService } from '../../../services/auth-providers.service';
import { CallService } from '../../../services/call.service';
import { CallMediaService, RemotePeer } from '../../../services/call-media.service';
import { CallChatPanelComponent } from '../chat/call-chat-panel';

/**
 * In-call view: self tile, remote peer tiles, controls.
 * Chat is delegated to `CallChatPanelComponent`.
 * Toggles (mute / camera) are requested via `output` — the View drives
 * `CallMediaService`. Leave is the same.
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

  // Re-exposed for template use.
  readonly peers = this.call.peers;
  readonly connected = this.call.connected;
  readonly myId = this.call.myId;

  constructor() {
    // No effects or viewChild needed for stream attachment — the template binds
    // `[srcObject]` directly on each video/audio element, so Angular
    // re-applies the value whenever the underlying signal flips (see `streamFor`).
  }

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
}
