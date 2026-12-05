import { Component, OnDestroy, effect, inject, signal, viewChild } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AuthProvidersService } from '../../services/auth-providers.service';
import { CallAccessService, AccessState } from '../../services/call-access.service';
import { CallService } from '../../services/call.service';
import { CallMediaService } from '../../services/call-media.service';
import { CallPreviewComponent } from './preview/call-preview';
import { CallInCallComponent } from './in-call/call-in-call';
/**
 * Thin View (Model-View-Component). Owns:
 *  - the access gate (`CallAccessService`) — notLoggedIn / roomNotFound /
 *    notInvited / validating / error / connectingRoom states,
 *  - the route code,
 *  - the pre-join → in-call switch (template `@switch`),
 *  - the join orchestration (getUserMedia + `CallMediaService.start`),
 *  - the local mic/camera UI state and the toggle commands to the media service,
 *  - teardown (leave the room if still joined).
 *
 * It does NOT own: room state (`CallService`), the media engine
 * (`CallMediaService`), the chat transcript (`CallChatService`), or any raw
 * socket work (`SocketGatewayService`).
 */
@Component({
  selector: 'app-call',
  standalone: true,
  imports: [RouterLink, CallPreviewComponent, CallInCallComponent],
  templateUrl: 'call.component.html',
  styleUrl: 'call.component.css',
})
export class CallComponent implements OnDestroy {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  readonly auth = inject(AuthProvidersService);
  readonly access = inject(CallAccessService);
  private readonly call = inject(CallService);
  private readonly media = inject(CallMediaService);

  readonly roomCode = signal<string>('');
  readonly accessState = this.access.state;
  readonly roomName = this.access.roomName;
  readonly showSkeleton = signal(false);
  /** Local UI state for the mute/camera toggles (the media service is source of truth for the wire). */
  readonly micOn = signal(true);
  readonly camOn = signal(true);
  readonly screenOn = signal(false);
  /** Exposed so the template's `@switch` can name the states. */
  readonly AccessState = AccessState;
  /** Join-error message surfaced in the `error` case (from `CallService.errorMsg`). */
  readonly callErrorMsg = this.call.errorMsg;

  private skeletonTimer: ReturnType<typeof setTimeout> | null = null;
  private joinInflight = false;
  private screenInflight = false;
  /** Named viewChild so the View can stop the preview's camera/mic tracks before the call starts. */
  readonly preview = viewChild.required<CallPreviewComponent>('preview');

  constructor() {
    const code = this.route.snapshot.queryParams['code'] as string ?? '';
    this.roomCode.set(code);
    this.access.check(code);

    // Keep the UI flag in sync when the media layer stops the share itself
    // (e.g. the browser's Esc / tab-close stopped the display stream).
    effect(() => {
      if (!this.media.localScreenSharing() && this.screenOn()) {
        this.screenOn.set(false);
      }
    });

    // Skeleton only while the access check is still in flight.
    effect(() => {
      const state = this.access.state();
      if (state === AccessState.Validating) {
        if (this.skeletonTimer === null) {
          this.skeletonTimer = setTimeout(() => this.showSkeleton.set(true), 200);
        }
      } else {
        if (this.skeletonTimer !== null) {
          clearTimeout(this.skeletonTimer);
          this.skeletonTimer = null;
        }
        this.showSkeleton.set(false);
      }
    });
  }

  // ---- join flow -----------------------------------------------------------

  /** Driven by `CallPreviewComponent` when the user clicks Join. */
  async onJoinConfirmed(displayName: string): Promise<void> {
    if (this.joinInflight) return;
    this.joinInflight = true;
    try {
      // Read the preview's device choices BEFORE joining. startJoin flips
      // state to AllowedJoined, and the template @switch then destroys the
      // <app-call-preview> — from that moment on, this.preview() (required
      // viewChild) throws NG0951. Any preview access after the join is the
      // NG0951 that killed the camera flow.
      const preview = this.preview();
      const cameraId = preview.selectedCamera();
      const micId = preview.selectedMic();
      preview.stopPreviewStream();

      const { ok, ack } = await this.access.startJoin(this.roomCode(), displayName);
      // The ack carries the authoritative rtpCapabilities — no need to read
      // them back out of `CallService`, which would race with the
      // gateway's `joinedSubject` synchrony.
      if (!ok || !ack?.rtpCapabilities) return;

      // Carry the verified devices into the real call stream — without this
      // the OS default would be picked silently and the user would see a
      // different camera than the one they tested.
      const stream = await this.acquireLocalStream(cameraId, micId);
      if (!stream) return;

      await this.media.start(stream, ack.existingProducers);
    } finally {
      this.joinInflight = false;
    }
  }

  private acquireLocalStream(cameraId?: string, micId?: string): Promise<MediaStream | null> {
    const video: MediaTrackConstraints = {
      width: { ideal: 1280 },
      height: { ideal: 720 },
    };
    if (cameraId) video.deviceId = { exact: cameraId };
    const audio: MediaTrackConstraints | boolean = micId ? { deviceId: { exact: micId } } : true;

    return navigator.mediaDevices.getUserMedia({ audio, video }).then((s) => s, () => null);
  }

  // ---- in-call toggles -----------------------------------------------------

  onToggleMute(): void {
    const next = !this.micOn();
    this.micOn.set(next);
    this.media.toggleMute(!next);
  }

  onToggleCamera(): void {
    const next = !this.camOn();
    this.camOn.set(next);
    this.media.toggleCamera(!next);
  }

  async onToggleScreenShare(): Promise<void> {
    if (this.screenInflight) return;
    this.screenInflight = true;
    try {
      if (this.screenOn()) {
        this.media.stopScreenShare();
        this.screenOn.set(false);
        return;
      }
      await this.media.startScreenShare();
      this.screenOn.set(true);
    } catch (err) {
      // A denied getDisplayMedia prompt surfaces as NotAllowedError — leave
      // the UI in the "not sharing" state and report via the existing error path.
      const message = err instanceof DOMException && err.name === 'NotAllowedError'
        ? 'Screen share permission was denied.'
        : err instanceof Error ? err.message : 'Failed to start screen share.';
      this.media.error.set(message);
    } finally {
      this.screenInflight = false;
    }
  }

  onLeave(): void {
    this.media.stop();
    if (this.call.state() === 'joined') {
      this.call.leaveRoom();
    }
    void this.router.navigate(['/']);
  }

  /** The host deleted the room: tear down media and go home. */
  onRoomDeleted(): void {
    this.media.stop();
    this.call.reset();
    void this.router.navigate(['/']);
  }

  ngOnDestroy(): void {
    if (this.call.state() === 'joined') {
      this.media.stop();
      this.call.leaveRoom();
    }
    if (this.skeletonTimer !== null) clearTimeout(this.skeletonTimer);
  }
}
