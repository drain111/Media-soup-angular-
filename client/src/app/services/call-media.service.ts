import { Injectable, inject, signal, OnDestroy } from '@angular/core';
import { Device, types as ms } from 'mediasoup-client';
import { Subscription } from 'rxjs';
import { CallService } from './call.service';
import { SocketGatewayService } from './socket.gateway.service';
import {
  ConsumeAck,
  JoinAck,
  NewProducerEvent,
  PauseStateEvent,
  ProduceAck,
  TransportAck,
} from '../models/call.model';

type Transport = ReturnType<Device['createSendTransport']>;
type Producer = Awaited<ReturnType<Transport['produce']>>;
type Consumer = Awaited<ReturnType<Transport['consume']>>;

export interface RemotePeer {
  socketId: string;
  name: string;
  hasAudio: boolean;
  hasVideo: boolean;
  muted: boolean;
  cameraOn: boolean;
  stream: MediaStream | null;
}

interface LocalProducers {
  audio?: Producer;
  video?: Producer;
}

type PeerConsumers = Partial<Record<'audio' | 'video', Consumer>>;

/**
 * Owns the mediasoup engine (device, transports, producers, consumers) and
 * exposes peer media streams to the in-call view. Talks only to:
 * - `CallService` for room state (peers, myId, rtpCapabilities, existingProducers).
 * - `SocketGatewayService` for the typed transport commands.
 * Does NOT depend on `CallChatService` or vice versa.
 */
@Injectable({ providedIn: 'root' })
export class CallMediaService implements OnDestroy {
  private readonly call = inject(CallService);
  private readonly gateway = inject(SocketGatewayService);

  readonly remotePeers = signal<RemotePeer[]>([]);
  readonly connected = signal(false);
  readonly error = signal<string | null>(null);

  private device: Device | null = null;
  private sendTransport: Transport | null = null;
  private recvTransport: Transport | null = null;
  private localProducers: LocalProducers = {};
  private readonly peerConsumers = new Map<string, PeerConsumers>();
  /** The stream handed to `start()` — kept so a reconnect rebuild can re-produce it without re-prompting getUserMedia.
   *  A signal (not a plain field) so the in-call self tile's `[srcObject]` re-applies reactively once the stream lands. */
  private readonly localStream = signal<MediaStream | null>(null);
  /** Tracked so `ngOnDestroy` can unsubscribe all live bridges. */
  private readonly subs = new Subscription();

  constructor() {
    this.attachStreams();
  }

  /**
   * Set up device, transports, and produce local media.
   * `rtpCapabilities` is read from CallService (which gets it from the joinRoom ack).
   */
  async start(localStream: MediaStream, existingProducers?: Record<string, unknown>[]): Promise<void> {
    this.stop();
    this.localStream.set(localStream);
    this.error.set(null);
    await this.setupDeviceAndProduce();
    // Replay the producers of members who were already in the room — `newProducer`
    // won't re-fire for them, so a late joiner must consume them now or it would
    // never see the existing members (they would appear only to members who joined
    // before them).
    for (const p of existingProducers ?? []) {
      const candidate = p as unknown as NewProducerEvent;
      if (candidate.producerId) {
        await this.onNewProducer(candidate);
      }
    }
    this.connected.set(true);
  }

  /** Releases the live event bridges. Idempotent — safe to call twice. */
  ngOnDestroy(): void {
    this.subs.unsubscribe();
    for (const p of Object.values(this.localProducers)) {
      if (p) {
        const maybeProducers = p as unknown as { closed?: boolean; close?: () => void };
        if (maybeProducers.closed === false) maybeProducers.close?.();
      }
    }
    this.localProducers = {};
    for (const map of this.peerConsumers.values()) {
      for (const c of Object.values(map)) {
        if (c) {
          const maybeConsumer = c as unknown as { closed?: boolean; close?: () => void };
          if (maybeConsumer.closed === false) maybeConsumer.close?.();
        }
      }
    }
    this.peerConsumers.clear();
    if (this.sendTransport && !this.sendTransport.closed) this.sendTransport.close();
    if (this.recvTransport && !this.recvTransport.closed) this.recvTransport.close();
    this.sendTransport = null;
    this.recvTransport = null;
    this.device = null;
  }

  private async setupDeviceAndProduce(): Promise<void> {
    const stream = this.localStream();
    if (!stream) throw new Error('no local stream');
    const caps = this.call.rtpCapabilities();
    if (!caps) throw new Error('missing rtpCapabilities');
    this.device = new Device();
    await this.device.load({ routerRtpCapabilities: caps });

    const sendAck: TransportAck = await this.gateway.createTransport({ direction: 'send' });
    const sendTransport = this.device.createSendTransport({
      id: sendAck.transportId,
      iceParameters: sendAck.iceParameters as ms.IceParameters,
      iceCandidates: sendAck.iceCandidates as ms.IceCandidate[],
      dtlsParameters: sendAck.dtlsParameters as ms.DtlsParameters,
      sctpParameters: sendAck.sctpParameters as ms.SctpParameters,
    });
    this.attachTransportEvents(sendTransport, 'send');
    this.sendTransport = sendTransport;

    const audioTrack = stream.getAudioTracks()[0];
    const videoTrack = stream.getVideoTracks()[0];
    if (audioTrack) this.localProducers.audio = await sendTransport.produce({ track: audioTrack });
    if (videoTrack) this.localProducers.video = await sendTransport.produce({ track: videoTrack });
  }

  /** Tear down everything. Idempotent. */
  stop(): void {
    this.teardownMediaObjects();
    this.remotePeers.set([]);
    this.connected.set(false);
    this.localStream.set(null);
  }

  /** Local mute/unmute — emits pauseResume via the gateway. */
  toggleMute(muted: boolean): void {
    const p = this.localProducers.audio;
    if (!p) return;
    if (muted) p.pause();
    else p.resume();
    void this.gateway.pauseResume({ producerId: p.id, paused: muted });
  }

  /** Local camera off/on — emits pauseResume via the gateway. */
  toggleCamera(off: boolean): void {
    const p = this.localProducers.video;
    if (!p) return;
    if (off) p.pause();
    else p.resume();
    void this.gateway.pauseResume({ producerId: p.id, paused: off });
  }

  /** Local preview stream (for the in-call self tile). Reactive — the self tile re-applies once the stream lands. */
  localPreviewStream(): MediaStream | null {
    return this.localStream();
  }

  // ---- private ----

  /** Bridge the gateway's typed streams into the mediasoup engine. */
  private attachStreams(): void {
    this.subs.add(
      this.gateway.rejoined.subscribe((ack: JoinAck) => {
        void this.rebuildAfterReconnect(ack);
      }),
    );
    this.subs.add(
      this.gateway.newProducer$.subscribe((p: NewProducerEvent) => {
        void this.onNewProducer(p);
      }),
    );
    this.subs.add(
      this.gateway.pauseState$.subscribe((p: PauseStateEvent) => {
        this.onPauseState(p);
      }),
    );
    this.subs.add(
      this.gateway.leftRoom$.subscribe((leavingId: string) => {
        this.onPeerLeft(leavingId);
      }),
    );
    // A failed auto-reconnect drops the socket without a leaveRoom/trackended
    // — the media engine would keep holding live transports (UDP sockets, DTLS
    // state) otherwise. `stop()` is idempotent, so this is a no-op if the user
    // has already left manually.
    this.subs.add(
      this.gateway.rejoinError$.subscribe(() => {
        this.stop();
      }),
    );
  }

  /** Rebuild transports/producers after an auto-reconnect re-join ack. */
  private async rebuildAfterReconnect(ack: JoinAck): Promise<void> {
    if (!this.localStream()) return;
    try {
      this.teardownMediaObjects();
      this.remotePeers.set([]);
      const caps = ack.rtpCapabilities ?? this.call.rtpCapabilities();
      if (!caps) throw new Error('missing rtpCapabilities on rejoin');
      await this.setupDeviceAndProduce();
      // Replay any existing producers the server still has in the room.
      for (const p of ack.existingProducers ?? []) {
        const candidate = p as unknown as NewProducerEvent;
        if (candidate.producerId) {
          await this.onNewProducer(candidate);
        }
      }
      this.connected.set(true);
      this.error.set(null);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : 'Failed to restore call after reconnect.');
      this.connected.set(false);
    }
  }

  private teardownMediaObjects(): void {
    for (const p of Object.values(this.localProducers)) {
      if (p) {
        const maybeProducers = p as unknown as { closed?: boolean; close?: () => void };
        if (maybeProducers.closed === false) maybeProducers.close?.();
      }
    }
    this.localProducers = {};

    for (const map of this.peerConsumers.values()) {
      for (const c of Object.values(map)) {
        if (c) {
          const maybeConsumer = c as unknown as { closed?: boolean; close?: () => void };
          if (maybeConsumer.closed === false) maybeConsumer.close?.();
        }
      }
    }
    this.peerConsumers.clear();

    if (this.sendTransport && !this.sendTransport.closed) this.sendTransport.close();
    if (this.recvTransport && !this.recvTransport.closed) this.recvTransport.close();
    this.sendTransport = null;
    this.recvTransport = null;
    this.device = null;
  }

  /** Incoming `newProducer` — lazily create recv transport + consume. */
  private async onNewProducer(p: NewProducerEvent): Promise<void> {
    try {
      if (!this.device) {
        this.error.set('not connected to room');
        return;
      }
      if (!this.recvTransport) {
        const recvAck: TransportAck = await this.gateway.createTransport({ direction: 'recv' });
        this.recvTransport = this.device.createRecvTransport({
          id: recvAck.transportId,
          iceParameters: recvAck.iceParameters as ms.IceParameters,
          iceCandidates: recvAck.iceCandidates as ms.IceCandidate[],
          dtlsParameters: recvAck.dtlsParameters as ms.DtlsParameters,
          sctpParameters: recvAck.sctpParameters as ms.SctpParameters,
        });
        this.attachTransportEvents(this.recvTransport, 'recv');
      }

      const canConsume = await this.gateway.canConsume({ producerId: p.producerId });
      if (!canConsume) return;

      const consumeAck: ConsumeAck = await this.gateway.consume({
        transportId: this.recvTransport.id,
        producerId: p.producerId,
        rtpCapabilities: this.device ? (this.device.recvRtpCapabilities) : undefined,
      });

        const consumer = (await this.recvTransport.consume({
        id: consumeAck.consumerId,
        producerId: p.producerId,
        kind: consumeAck.kind,
        rtpParameters: consumeAck.rtpParameters as ms.RtpParameters,
      })) as Consumer;

      consumer.resume();
      await this.gateway.resumeConsumer({ consumerId: consumer.id });

      this.upsertPeer(p.producerSocketId, p.kind, consumer);
      this.rememberConsumer(p.producerSocketId, p.kind, consumer);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Incoming `pauseState` broadcast from another peer. */
  private onPauseState(p: PauseStateEvent): void {
    this.remotePeers.update((list) =>
      list.map((peer) => {
        if (peer.socketId !== p.producerSocketId) return peer;
        if (p.kind === 'audio') return { ...peer, muted: p.paused };
        return { ...peer, cameraOn: !p.paused };
      }),
    );
  }

  /** `leftRoom` / `trackended` cleanup for one peer. */
  private onPeerLeft(peerId: string): void {
    for (const kind of ['audio', 'video'] as const) {
      const map = this.peerConsumers.get(peerId);
      const c = map?.[kind];
      if (c && !c.closed) c.close();
      if (map) delete map[kind];
      if (map && !map.audio && !map.video) this.peerConsumers.delete(peerId);
    }
    this.remotePeers.update((list) => list.filter((peer) => peer.socketId !== peerId));
  }

  private attachTransportEvents(transport: Transport, label: string): void {
    transport.on('connect', (data: { dtlsParameters: ms.DtlsParameters }, callback: () => void, errback: (e: Error) => void) => {
      this.gateway
        .connectTransport({ transportId: transport.id, dtlsParameters: data.dtlsParameters })
        .then(callback)
        .catch(errback);
    });
    transport.on('produce', (opts: { kind: 'audio' | 'video'; rtpParameters: ms.RtpParameters; appData?: object }, cb: (r: ProduceAck) => void, eb: (e: Error) => void) => {
      this.gateway
        .produce({
          transportId: transport.id,
          kind: opts.kind,
          rtpParameters: opts.rtpParameters,
          appData: opts.appData,
        })
        .then(cb)
        .catch(eb);
    });
    transport.on('connectionstatechange', (state: string) => {
      if (state === 'failed') {
        this.error.set(`${label} transport failed`);
        if (!transport.closed) transport.close();
      }
    });
  }

  private upsertPeer(socketId: string, kind: 'audio' | 'video', consumer: Consumer): void {
    const existing = this.remotePeers().find((peer) => peer.socketId === socketId);
    const map = this.peerConsumers.get(socketId) ?? {};
    map[kind] = consumer;

    const tracks: MediaStreamTrack[] =
      kind === 'audio'
        ? [consumer.track, ...(map.video?.track ? [map.video.track] : [])]
        : [consumer.track, ...(map.audio?.track ? [map.audio.track] : [])];
    const stream = new MediaStream(tracks);
    const name = this.call.peerName(socketId);
    const next: RemotePeer = existing
      ? { ...existing, name, stream, hasAudio: existing.hasAudio || kind === 'audio', hasVideo: existing.hasVideo || kind === 'video' }
      : { socketId, name, hasAudio: kind === 'audio', hasVideo: kind === 'video', muted: false, cameraOn: true, stream };
    this.remotePeers.update((list) => {
      const i = list.findIndex((peer) => peer.socketId === socketId);
      if (i >= 0) {
        const copy = list.slice();
        copy[i] = next;
        return copy;
      }
      return [...list, next];
    });
  }

  private rememberConsumer(socketId: string, kind: 'audio' | 'video', consumer: Consumer): void {
    const map = this.peerConsumers.get(socketId) ?? {};
    map[kind] = consumer;
    this.peerConsumers.set(socketId, map);
    consumer.on('trackended', () => {
      map[kind] = undefined;
      this.rebuildPeerStream(socketId);
    });
    consumer.on('transportclose', () => {
      this.onPeerLeft(socketId);
    });
  }

  private rebuildPeerStream(socketId: string): void {
    const map = this.peerConsumers.get(socketId);
    const tracks: MediaStreamTrack[] = [];
    if (map?.audio?.track) tracks.push(map.audio.track);
    if (map?.video?.track) tracks.push(map.video.track);
    const stream = tracks.length ? new MediaStream(tracks) : null;
    this.remotePeers.update((list) => list.map((peer) => (peer.socketId === socketId ? { ...peer, stream } : peer)));
  }
}
