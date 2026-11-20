import { Component, ElementRef, OnDestroy, signal, viewChild } from '@angular/core';
import { PLATFORM_ID, AfterViewInit, inject, effect, afterRenderEffect } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { AuthProvidersService } from './services/auth-providers.service.js';
import { CallAccessService, AccessState } from './services/call-access.service.js';
import { isPlatformBrowser, SlicePipe, UpperCasePipe } from '@angular/common';
import { CallWsService } from './services/call-ws.service.js';
import { ChatMessage } from './services/call-ws.service.js';
import { ChatService } from './services/chat.service.js';
import { CallMediasoupService, NewProducerEvent, PauseStateEvent, RemotePeer } from './services/call-mediasoup.service.js';
import { formatTime as formatTimeUtil } from './utils/time-format.js';

interface MediaDevice {
  deviceId: string;
  label: string;
}

@Component({
  selector: 'app-call-placeholder',
  standalone: true,
  imports: [RouterLink, UpperCasePipe, SlicePipe],
  templateUrl: 'call-placeholder.page.html',
  styleUrl: 'call-placeholder.page.css'
})
export class CallPlaceholderPage implements AfterViewInit, OnDestroy {
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  auth = inject(AuthProvidersService);
  private access = inject(CallAccessService);
  ws = inject(CallWsService);
  private media = inject(CallMediasoupService);
  private joinInflight = false;

  private isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  private initialDisplayNameSet = false;
  readonly previewVideo = viewChild<ElementRef<HTMLVideoElement>>('previewVideo');
  /** The joined in-call video (only exists in the 'joined' branch). Non-required so it's null-safe before render. */
  readonly selfVideo = viewChild<ElementRef<HTMLVideoElement>>('selfVideo');
  showSkeleton = signal(false);
  private skeletonTimer: ReturnType<typeof setTimeout> | null = null;
  accessState = this.access.state;
  roomName = this.access.roomName;
  readonly roomCode = signal<string>('');

  cameras = signal<MediaDevice[]>([]);
  mics = signal<MediaDevice[]>([]);
  speakers = signal<MediaDevice[]>([]);
  selectedCamera = signal<string>('');
  selectedMic = signal<string>('');
  selectedSpeaker = signal<string>('');
  micVolumePercent = signal<number>(0);

  displayName = signal<string>('');
  chatInput = signal<string>('');
  readonly chat = inject(ChatService);
  /** Preview-only stream (device-check screen). Replaced by CallMediasoupService's own getUserMedia call on join — stopped explicitly first so its tracks don't leak. */
  private previewStream: MediaStream | null = null;
  private audioMeterStream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private animationFrameId: number | null = null;
  private deviceStarted = false;

  constructor() {
    const code = this.route.snapshot.queryParams['code'] as string ?? '';
    this.roomCode.set(code);
    this.access.check(code);
    if (!this.isBrowser) return;

    // Start device selection once access is allowed
    effect(() => {
      const state = this.accessState();
      if (state === AccessState.Validating) {
        // only arm the timer once per validating period
        if (this.skeletonTimer === null) {
          this.skeletonTimer = setTimeout(() => this.showSkeleton.set(true), 200);
        }
      } else {
        // left "validating" — cancel any pending timer and hide the skeleton
        if (this.skeletonTimer !== null) {
          clearTimeout(this.skeletonTimer);
          this.skeletonTimer = null;
        }
        this.showSkeleton.set(false);
      }
      if (state === AccessState.Allowed && !this.deviceStarted) {
        this.deviceStarted = true;
        this.startDeviceSelection();
      }
    });

    // Attach the local stream + remote peer streams to the <video>/<audio> elements
    // once they exist in the DOM (the 'joined' branch renders them).
    afterRenderEffect(() => {
      if (!this.isBrowser) return;
      this.attachSelfStream();
      this.attachRemoteStreams();
    });

    // Keep the transcript pinned to the bottom whenever the transcript grows
    // (new message, or a fresh join/re-join ack that repopulates the list).
    effect(() => {
      if (!this.chat.messages().length) return;
      this.scrollChatToBottom();
    });
  }

  ngAfterViewInit(): void {
    if (!this.isBrowser) return;
    const user = this.auth.user();
    if (user?.name && !this.initialDisplayNameSet) {
      this.initialDisplayNameSet = true;
      this.displayName.set(user.name);
    }
  }

  /** Called from the page's join handler after `ws.joinRoom` acks. */
  async onJoinConfirmed(): Promise<void> {
    if (this.joinInflight) return;
    this.joinInflight = true;
    try {
      const caps = this.ws.rtpCapabilities();
      // The preview stream (if any) was only for the device-check screen.
      // CallMediasoupService owns the call's real media lifecycle from here
      // on — stop the preview's tracks explicitly so they aren't silently
      // abandoned once a fresh stream is acquired below.
      this.stopPreviewStream();
      const stream = await this.acquireLocalStream();
      if (!stream || !caps) return;
      // Close any consumers from a previous session — the rebuild below will
      // re-populate remotePeers as newProducer events arrive again.
      const peers = this.media.remotePeers();
      for (const peer of peers) this.media.onPeerLeft(peer.socketId);
      await this.media.start(stream, caps);
      this.attachSelfStream();
      this.attachBroadcasts();
      for (const p of this.ws.existingProducers()) {
        void this.media.onNewProducer(p as NewProducerEvent);
      }
    } finally {
      this.joinInflight = false;
      
    }
  }

  private acquireLocalStream(): Promise<MediaStream | null> {
    return navigator.mediaDevices.getUserMedia({
      audio: true,
      video: {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        ...(this.selectedCamera() ? { deviceId: { exact: this.selectedCamera() } } : {}),
      },
    });
  }

  private attachBroadcasts(): void {
    this.ws.on('newProducer', (p: unknown) => {
      void this.media.onNewProducer(p as NewProducerEvent);
    });
    this.ws.on('pauseState', (p: unknown) => {
      this.media.onPauseState(p as PauseStateEvent);
    });
    this.ws.on('leftRoom', (peerId: unknown) => {
      this.media.onPeerLeft(String(peerId));
    });
  }

  private async startDeviceSelection(): Promise<void> {
    let unlockStream: MediaStream | null = null;
    try {
      // Requesting once, with both kinds, unlocks device labels for
      // enumerateDevices AND doubles as the mic-meter source below — no
      // need for startMicMeter to request the mic a second time.
      unlockStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
    } catch {
      // Continue anyway — some devices may still be listed without labels.
    }

    const devices = await navigator.mediaDevices.enumerateDevices();
    this.cameras.set(devices.filter(d => d.kind === 'videoinput'));
    this.mics.set(devices.filter(d => d.kind === 'audioinput'));
    this.speakers.set(devices.filter(d => d.kind === 'audiooutput'));

    if (this.cameras().length > 0) {
      this.selectedCamera.set(this.cameras()[0].deviceId);
      await this.startVideoPreview();
    }
    if (this.mics().length > 0) {
      this.selectedMic.set(this.mics()[0].deviceId);
    }

    await this.startMicMeter(unlockStream);
  }

  private async startVideoPreview(): Promise<void> {
    try {
      const constraints: MediaStreamConstraints = {
        audio: false,
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      };
      if (this.selectedCamera()) {
        constraints.video = { ...constraints.video as any, deviceId: { exact: this.selectedCamera() } } as any;
      }
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.stopPreviewStream();
      this.previewStream = stream;
      const videoEl = this.previewVideo()?.nativeElement;
      if (videoEl) {
        videoEl.srcObject = stream;
      }
    } catch {
      // Camera unavailable
    }
  }

  private stopPreviewStream(): void {
    if (this.previewStream) {
      this.previewStream.getTracks().forEach(t => t.stop());
      this.previewStream = null;
    }
    if(this.audioContext) {
      this.audioContext?.close().catch(() => {});
      this.audioContext=null;
    }
  }

  /** Mic meter. Reuses `reuseStream` (from startDeviceSelection's own getUserMedia call) when given, instead of requesting the mic a second time. */
  private async startMicMeter(reuseStream?: MediaStream | null): Promise<void> {
    if (this.analyser) return;
    try {
      const audioStream = reuseStream ?? await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      this.audioMeterStream = audioStream;
      this.audioContext = new AudioContext();
      const source = this.audioContext.createMediaStreamSource(audioStream);
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);

      const data = new Uint8Array(this.analyser.frequencyBinCount);
      const tick = () => {
        if (!this.analyser) return;
        if (!this.ws.micOn()) {
          this.micVolumePercent.set(0);
          this.animationFrameId = requestAnimationFrame(tick);
          return;
        }
        this.analyser.getByteFrequencyData(data);
        const avg = data.reduce((a: number, b: number) => a + b, 0) / data.length;
        this.micVolumePercent.set(Math.min(100, (avg / 128) * 100));
        this.animationFrameId = requestAnimationFrame(tick);
      };
      this.animationFrameId = requestAnimationFrame(tick);
    } catch {
      // Mic unavailable
    }
  }

  async onCameraChange(event: Event): Promise<void> {
    const deviceId = (event.target as HTMLSelectElement).value;
    this.selectedCamera.set(deviceId);
    await this.startVideoPreview();
  }

  async onMicChange(event: Event): Promise<void> {
    const deviceId = (event.target as HTMLSelectElement).value;
    this.selectedMic.set(deviceId);
    if (this.audioContext) {
      await this.audioContext.close();
      this.audioContext = null;
      this.analyser = null;
    }
    if (this.animationFrameId != null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    // Only stop the dedicated meter stream if it's not the same one backing
    // the video preview — startDeviceSelection's unlockStream is already
    // owned by startMicMeter via audioMeterStream, so this is always safe.
    if (this.audioMeterStream) {
      this.audioMeterStream.getTracks().forEach(t => t.stop());
      this.audioMeterStream = null;
    }
    await this.startMicMeter();
  }

  async onSpeakerChange(event: Event): Promise<void> {
    const deviceId = (event.target as HTMLSelectElement).value;
    this.selectedSpeaker.set(deviceId);
    const videoEl = this.previewVideo()?.nativeElement;
    if (videoEl && this.selectedSpeaker()) {
      await videoEl.setSinkId(deviceId).catch(() => {});
    }
  }

  async testSpeaker(): Promise<void> {
    try {
      const ctx = new AudioContext();
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0.1;
      oscillator.type = 'sine';
      oscillator.frequency.value = 440;
      oscillator.connect(gain);
      gain.connect(ctx.destination);
      oscillator.start();
      setTimeout(() => {
        oscillator.stop();
        ctx.close().catch(() => {});
      }, 500);
    } catch {
      // Speaker test failed
    }
  }

  onDisplayNameInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.displayName.set(value.slice(0, 50));
  }

  onJoin(): void {
    const name = this.displayName().trim();
    if (!name) return;
    void (async () => {
      const ok = await this.access.startJoin(this.roomCode(), name);
      if (ok) await this.onJoinConfirmed();
    })();
  }

  onLeave(): void {
    void this.media.stop();
    this.media.detachRejoinHandler();
    this.ws.leaveRoom();
    this.stopPreviewStream();
    this.router.navigate(['/']);
  }

  toggleMute(): void {
    const next = !this.ws.micOn();
    this.ws.micOn.set(next);
    if (next) this.micVolumePercent.set(0);
    this.media.toggleMute(!next);
  }

  toggleCamera(): void {
    const next = !this.ws.camOn();
    this.ws.camOn.set(next);
    this.media.toggleCamera(!next);
  }

  myId(): string {
    return this.ws.myId();
  }

  /** Read the current media state for a peer (template binding + stream attachment). */
  mediaFor(socketId: string): RemotePeer | undefined {
    return this.media.remotePeers().find((p) => p.socketId === socketId);
  }

  onChatInput(event: Event): void {
    this.chatInput.set((event.target as HTMLInputElement).value.slice(0, 500));
  }

  sendChat(event : Event): void {
    // prevent redirect
    event.preventDefault();
    const draft = this.chatInput().trim();
    if (!draft) return;
    this.chat.send(draft);
    this.chatInput.set('');
  }

  isMine(message: ChatMessage): boolean {
    return this.chat.isMine(message);
  }

  formatTime(ts: number): string {
    return formatTimeUtil(ts);
  }

  private scrollChatToBottom(): void {
    const el = document.getElementById('chat-body');
    if (el && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
  }

  private attachSelfStream(): void {
    const el = this.selfVideo()?.nativeElement;
    // CallMediasoupService keeps the actual call stream; the page only needs
    // to read it back out for the self-view tile once it's live.
    if (el) el.srcObject = this.media.localPreviewStream();
  }

  private attachRemoteStreams(): void {
    for (const peer of this.media.remotePeers()) {
      const v = document.getElementById('remote-' + peer.socketId) as HTMLVideoElement | null;
      if (v && v.srcObject !== peer.stream) v.srcObject = peer.stream;
      const a = document.getElementById('remote-' + peer.socketId + '-audio') as HTMLAudioElement | null;
      if (a) a.srcObject = peer.stream ?? null;
    }
  }

  ngOnDestroy(): void {
    void this.media.stop();
    this.media.detachRejoinHandler();
    if (this.ws.state() !== 'disconnected') {
      this.ws.leaveRoom();
    }
    if (this.animationFrameId != null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    this.stopPreviewStream();
    if (this.audioMeterStream) {
      this.audioMeterStream.getTracks().forEach(t => t.stop());
      this.audioMeterStream = null;
    }
    if (this.skeletonTimer !== null) clearTimeout(this.skeletonTimer);
    this.audioContext?.close().catch(() => {});
  }
}