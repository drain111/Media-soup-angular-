import { Component, ElementRef, OnDestroy, effect, inject, output, signal, viewChild } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { PLATFORM_ID } from '@angular/core';
import { AuthProvidersService } from '../../../services/auth-providers.service';
import { CallAccessService } from '../../../services/call-access.service';
import { AccessState } from '../../../services/call-access.service';

interface MediaDevice {
  deviceId: string;
  label: string;
}

/**
 * Pre-join device panel: camera / mic / speaker selectors, video preview,
 * mic meter, and speaker test. The join button + name input live in the
 * parent CallComponent so the parent owns the route code and the join
 * flow.
 */
@Component({
  selector: 'app-call-preview',
  standalone: true,
  templateUrl: './call-preview.html',
  styleUrl: './call-preview.css',

})
export class CallPreviewComponent implements OnDestroy {
  /** Fired when the user clicks Join — the parent owns the room code and orchestration. */
  readonly join = output<string>();
  private readonly isBrowser = isPlatformBrowser(inject(PLATFORM_ID));
  private readonly auth = inject(AuthProvidersService);
  private readonly access = inject(CallAccessService);

  roomName = this.access.roomName;

  readonly previewVideo = viewChild<ElementRef<HTMLVideoElement>>('previewVideo');

  cameras = signal<MediaDevice[]>([]);
  mics = signal<MediaDevice[]>([]);
  speakers = signal<MediaDevice[]>([]);
  selectedCamera = signal<string>('');
  selectedMic = signal<string>('');
  selectedSpeaker = signal<string>('');
  micVolumePercent = signal<number>(0);
  displayName = signal<string>('');

  private previewStream: MediaStream | null = null;
  private audioMeterStream: MediaStream | null = null;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private animationFrameId: number | null = null;
  private deviceStarted = false;
  private initialDisplayNameSet = false;

  constructor() {
    effect(() => {
      const user = this.auth.user();
      if (user?.name && !this.initialDisplayNameSet) {
        this.initialDisplayNameSet = true;
        this.displayName.set(user.name);
      }
    });

    effect(() => {
      if (this.access.state() === AccessState.Allowed && !this.deviceStarted && this.isBrowser) {
        this.deviceStarted = true;
        void this.startDeviceSelection();
      }
    });
  }

  onJoin(): void {
    const name = this.displayName().trim();
    if (!name) return;
    this.join.emit(name);
  }

  onDisplayNameInput(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.displayName.set(value.slice(0, 50));
  }

  async onCameraChange(event: Event): Promise<void> {
    const deviceId = (event.target as HTMLSelectElement).value;
    this.selectedCamera.set(deviceId);
    await this.startVideoPreview();
  }

  async onMicChange(event: Event): Promise<void> {
    const deviceId = (event.target as HTMLSelectElement).value;
    this.selectedMic.set(deviceId);
    await this.restartMicMeter();
  }

  async onSpeakerChange(event: Event): Promise<void> {
    const deviceId = (event.target as HTMLSelectElement).value;
    this.selectedSpeaker.set(deviceId);
    const videoEl = this.previewVideo()?.nativeElement;
    if (videoEl && this.selectedSpeaker()) {
      await videoEl.setSinkId(deviceId).catch(() => {});
    }
  }

  testSpeaker(): void {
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
        void ctx.close().catch(() => {});
      }, 500);
    } catch {
      // Speaker test failed
    }
  }

  /** Called from the parent before starting the call — stop the preview's tracks. */
  stopPreviewStream(): void {
    if (this.previewStream) {
      this.previewStream.getTracks().forEach((t) => t.stop());
      this.previewStream = null;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    if (this.animationFrameId != null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
  }

  private async startDeviceSelection(): Promise<void> {
    let unlockStream: MediaStream | null = null;
    try {
      unlockStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
    } catch {
      // Continue anyway — some devices may still be listed without labels.
    }

    const devices = await navigator.mediaDevices.enumerateDevices();
    this.cameras.set(devices.filter((d) => d.kind === 'videoinput'));
    this.mics.set(devices.filter((d) => d.kind === 'audioinput'));
    this.speakers.set(devices.filter((d) => d.kind === 'audiooutput'));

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
        constraints.video = {
          ...(constraints.video as { width?: object; height?: object }),
          deviceId: { exact: this.selectedCamera() },
        };
      }
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      this.previewStream?.getTracks().forEach((t) => t.stop());
      this.previewStream = stream;
      const videoEl = this.previewVideo()?.nativeElement;
      if (videoEl) videoEl.srcObject = stream;
    } catch {
      // Camera unavailable
    }
  }

  private async startMicMeter(reuseStream?: MediaStream | null): Promise<void> {
    if (this.analyser) return;
    try {
      const audioStream = reuseStream ?? (await navigator.mediaDevices.getUserMedia({ audio: true, video: false }));
      this.audioMeterStream = audioStream;
      this.audioContext = new AudioContext();
      const source = this.audioContext.createMediaStreamSource(audioStream);
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 256;
      source.connect(this.analyser);

      const data = new Uint8Array(this.analyser.frequencyBinCount);
      const tick = () => {
        if (!this.analyser) return;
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

  private async restartMicMeter(): Promise<void> {
    if (this.analyser) {
      this.analyser = null;
      this.audioContext = null;
    }
    if (this.audioMeterStream) {
      this.audioMeterStream.getTracks().forEach((t) => t.stop());
      this.audioMeterStream = null;
    }
    if (this.animationFrameId != null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }
    await this.startMicMeter();
  }

  ngOnDestroy(): void {
    this.stopPreviewStream();
    if (this.audioMeterStream) {
      this.audioMeterStream.getTracks().forEach((t) => t.stop());
      this.audioMeterStream = null;
    }
  }
}
