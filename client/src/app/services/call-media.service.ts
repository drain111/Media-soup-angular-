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
  ProducerClosedEvent,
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
  sharingScreen: boolean;
  stream: MediaStream | null;
  screenStream: MediaStream | null;
}

interface LocalProducers {
  audio?: Producer;
  camera?: Producer;
  screen?: Producer;
}

type PeerSlot = 'audio' | 'camera' | 'screen';

type PeerConsumers = Partial<Record<PeerSlot, Consumer>>;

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
  readonly localScreenSharing = signal(false);

  private device: Device | null = null;
  private sendTransport: Transport | null = null;
  private recvTransport: Transport | null = null;
  private localProducers: LocalProducers = {};
  private readonly peerConsumers = new Map<string, PeerConsumers>();
  /** The stream handed to `start()` — kept so a reconnect rebuild can re-produce it without re-prompting getUserMedia.
   *  A signal (not a plain field) so the in-call self tile's `[srcObject]` re-applies reactively once the stream lands. */
  private readonly localStream = signal<MediaStream | null>(null);
  /** Local screen-share stream — kept so a reconnect rebuild can re-produce it. */
  private localScreenStream: MediaStream | null = null;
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

  /** Releases the live event bridges. Delegates all media teardown to `stop()`. */
  ngOnDestroy(): void {
    this.subs.unsubscribe();
    this.stop();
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
    if (videoTrack) {
      this.localProducers.camera = await sendTransport.produce({ track: videoTrack, appData: { source: 'camera' } });
    }
  }

  /** Tear down everything. Idempotent. */
  stop(): void {
    this.teardownMediaObjects();
    this.disposeScreenStream();
    this.remotePeers.set([]);
    this.connected.set(false);
    this.localStream.set(null);
  }

  // ---- screen share ---------------------------------------------------------

  /**
   * Start sharing the local screen: acquires a display stream and produces it
   * on the existing send transport. The browser may stop the stream on its own
   * (Esc / tab closed) — the track's `ended` event auto-stops the share.
   */
  async startScreenShare(): Promise<void> {
    if (this.localScreenSharing()) return;
    if (!this.sendTransport || this.sendTransport.closed) throw new Error('not connected to room');
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('no screen track');

    const producer = await this.sendTransport.produce({ track, appData: { source: 'screen' } });
    this.localScreenStream = stream;
    this.localProducers.screen = producer;
    track.onended = () => this.stopScreenShare();
    this.localScreenSharing.set(true);
  }

  /** Stop the local screen share. Idempotent. */
  stopScreenShare(): void {
    if (!this.localProducers.screen && !this.localScreenStream && !this.localScreenSharing()) return;
    const producer = this.localProducers.screen;
    if (producer) delete this.localProducers.screen;
    this.disposeScreenStream();
    this.localScreenSharing.set(false);
    // Tell the server to close its copy of the producer — the client `Producer`
    // has no wire "stop"; without this the producer would stay alive on the
    // server (and in peers' `existingProducers`) until our socket left.
    // Closing it there fires `producerclose` on every remote consumer.
    if (producer && !producer.closed && producer.id) {
      void this.gateway.closeProducer({ producerId: producer.id }).catch(() => {});
    }
    this.closeProducerLocal(producer);
  }

  private closeProducerLocal(producer: Producer | undefined): void {
    if (!producer) return;
    const maybe = producer as unknown as { closed?: boolean; close?: () => void };
    if (maybe.closed === false) maybe.close?.();
  }

  /** The live local screen-share stream (for the sharer's own preview tile). */
  localScreenStreamPreview(): MediaStream | null {
    return this.localScreenStream;
  }

  private disposeScreenStream(): void {
    if (this.localScreenStream) {
      for (const t of this.localScreenStream.getTracks()) t.stop();
      this.localScreenStream = null;
    }
    this.localScreenSharing.set(false);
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
    const p = this.localProducers.camera;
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
      this.gateway.producerClosed$.subscribe((p: ProducerClosedEvent) => {
        this.onProducerClosed(p);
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
      // Re-produce any live screen share after the rebuild.
      if (this.localScreenStream && this.sendTransport && !this.sendTransport.closed) {
        const screenTrack = this.localScreenStream.getVideoTracks()[0];
        if (screenTrack && screenTrack.readyState === 'live' && !this.localProducers.screen) {
          this.localProducers.screen = await this.sendTransport.produce({ track: screenTrack, appData: { source: 'screen' } });
        }
      }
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

      const slot: PeerSlot = this.slotFor(p);
      this.upsertPeer(p.producerSocketId, slot, consumer);
      this.rememberConsumer(p.producerSocketId, slot, consumer);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Map a producer's `kind` + `appData.source` to a peer-consumer slot. */
  private slotFor(p: NewProducerEvent): PeerSlot {
    if (p.kind !== 'video') return 'audio';
    return (p.appData as { source?: string } | undefined)?.source === 'screen' ? 'screen' : 'camera';
  }

  /**
   * `producerClosed` from the server: a peer closed one of its producers
   * (e.g. stopped a screen share) while staying in the room. Close the matching
   * local consumer and refresh the peer's streams — the tile for that producer
   * disappears in the UI.
   */
  private onProducerClosed(p: ProducerClosedEvent): void {
    for (const [socketId, map] of Array.from(this.peerConsumers.entries())) {
      for (const slot of ['audio', 'camera', 'screen'] as const) {
        const c = map[slot];
        if (!c || c.producerId !== p.producerId) continue;
        if (!c.closed) c.close();
        delete map[slot];
        if (!map.audio && !map.camera && !map.screen) this.peerConsumers.delete(socketId);
        this.rebuildPeerStream(socketId);
        break;
      }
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
    for (const slot of ['audio', 'camera', 'screen'] as const) {
      const map = this.peerConsumers.get(peerId);
      const c = map?.[slot];
      if (c && !c.closed) c.close();
      if (map) delete map[slot];
      if (map && !map.audio && !map.camera && !map.screen) this.peerConsumers.delete(peerId);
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

  private upsertPeer(socketId: string, slot: PeerSlot, consumer: Consumer): void {
    const existing = this.remotePeers().find((peer) => peer.socketId === socketId);
    const map = this.peerConsumers.get(socketId) ?? {};
    map[slot] = consumer;

    let next: RemotePeer;
    if (slot === 'screen') {
      const base: RemotePeer = existing
        ? { ...existing }
        : {
            socketId,
            name: this.call.peerName(socketId),
            hasAudio: map.audio ? true : false,
            hasVideo: map.camera ? true : false,
            muted: false,
            cameraOn: true,
            sharingScreen: false,
            stream: null,
            screenStream: null,
          };
      base.screenStream = new MediaStream([consumer.track]);
      base.sharingScreen = true;
      next = base;
    } else {
      const tracks: MediaStreamTrack[] =
        slot === 'audio'
          ? [consumer.track, ...(map.camera?.track ? [map.camera.track] : [])]
          : [consumer.track, ...(map.audio?.track ? [map.audio.track] : [])];
      const stream = new MediaStream(tracks);
      next = existing
        ? { ...existing, name: this.call.peerName(socketId), stream, hasAudio: existing.hasAudio || slot === 'audio', hasVideo: existing.hasVideo || slot === 'camera' }
        : {
            socketId,
            name: this.call.peerName(socketId),
            hasAudio: slot === 'audio',
            hasVideo: slot === 'camera',
            muted: false,
            cameraOn: true,
            sharingScreen: false,
            stream,
            screenStream: null,
          };
    }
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

  private rememberConsumer(socketId: string, slot: PeerSlot, consumer: Consumer): void {
    const map = this.peerConsumers.get(socketId) ?? {};
    map[slot] = consumer;
    this.peerConsumers.set(socketId, map);
    consumer.on('trackended', () => {
      map[slot] = undefined;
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
    if (map?.camera?.track) tracks.push(map.camera.track);
    const stream = tracks.length ? new MediaStream(tracks) : null;
    const screenStream = map?.screen?.track ? new MediaStream([map.screen.track]) : null;
    this.remotePeers.update((list) =>
      list.map((peer) =>
        peer.socketId === socketId
          ? { ...peer, stream, screenStream, sharingScreen: screenStream !== null }
          : peer,
      ),
    );
  }
}
