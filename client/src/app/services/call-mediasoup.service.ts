import { Injectable, inject, signal } from '@angular/core';
import { Device, types as ms } from 'mediasoup-client';
import { CallWsService, JoinAck } from './call-ws.service.js';

type Transport = ReturnType<Device['createSendTransport']>;
type Producer = Awaited<ReturnType<Transport['produce']>>;
type Consumer = Awaited<ReturnType<Transport['consume']>>;

export interface NewProducerEvent {
  producerId: string;
  producerSocketId: string;
  kind: 'audio' | 'video';
  rtpParameters: ms.RtpParameters;
  appData?: object;
}

export interface PauseStateEvent {
  producerId: string;
  producerSocketId: string;
  kind: 'audio' | 'video';
  paused: boolean;
}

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

interface TransportAck {
  transportId: string;
  iceParameters: ms.IceParameters;
  iceCandidates: ms.IceCandidate[];
  dtlsParameters: ms.DtlsParameters;
  sctpParameters?: ms.SctpParameters;
}

@Injectable({ providedIn: 'root' })
export class CallMediasoupService {
  private readonly ws = inject(CallWsService);

  readonly remotePeers = signal<RemotePeer[]>([]);
  readonly connected = signal(false);
  readonly error = signal<string | null>(null);
  readonly rtpCapabilities = signal<object | null>(null);

  private device: Device | null = null;
  private sendTransport: Transport | null = null;
  private recvTransport: Transport | null = null;
  private localProducers: LocalProducers = {};
  private readonly peerConsumers = new Map<string, PeerConsumers>();
  /** The stream handed to `start()` — kept so a reconnect rebuild can re-produce it without re-prompting getUserMedia. */
  private localStream: MediaStream | null = null;

  constructor() {
    // Rebuild transports/producers after the ws layer silently re-joins
    // following a dropped connection. The old server-side socket (and
    // everything mediasoup tracked under it) is gone — all local media
    // objects must be recreated against the new one.
    this.ws.onRejoined = (ack) => {
      void this.rebuildAfterReconnect(ack);
    };
  }
  
  /**
   * Set up device, transports, and produce local media.
   * `rtpCapabilities` comes from the `joinRoom` ack (see `CallWsService.rtpCapabilities`).
   */
  async start(localStream: MediaStream, rtpCapabilities: object): Promise<void> {
    await this.stop();
    this.localStream = localStream;
    this.rtpCapabilities.set(rtpCapabilities);
    this.error.set(null);
    await this.setupDeviceAndProduce(rtpCapabilities);
    this.connected.set(true);
  }

  private async setupDeviceAndProduce(rtpCapabilities: object): Promise<void> {
    const socket = this.ws.getSocket();
    if (!socket) throw new Error('not connected');
    if (!this.localStream) throw new Error('no local stream');

    this.device = new Device();
    await this.device.load({ routerRtpCapabilities: rtpCapabilities as ms.RtpCapabilities });

    const sendAck = (await socket.emitWithAck('createTransport', { direction: 'send' })) as TransportAck;
    const sendTransport = this.device.createSendTransport({
      id: sendAck.transportId,
      iceParameters: sendAck.iceParameters,
      iceCandidates: sendAck.iceCandidates,
      dtlsParameters: sendAck.dtlsParameters,
      sctpParameters: sendAck.sctpParameters,
    });
    this.attachTransportEvents(sendTransport, 'send');
    this.sendTransport = sendTransport;

    const audioTrack = this.localStream.getAudioTracks()[0];
    const videoTrack = this.localStream.getVideoTracks()[0];
    if (audioTrack) this.localProducers.audio = await sendTransport.produce({ track: audioTrack });
    if (videoTrack) this.localProducers.video = await sendTransport.produce({ track: videoTrack });
  }

  /** Called after the ws layer transparently re-joins post-reconnect. Tears down and recreates everything against the new server-side socket. */
  private async rebuildAfterReconnect(ack: JoinAck): Promise<void> {
    if (!this.localStream) return;
  try {
    this.teardownMediaObjects();
    this.remotePeers.set([]);
    const caps = ack.rtpCapabilities ?? this.rtpCapabilities();
    if (!caps) throw new Error('missing rtpCapabilities on rejoin');
    await this.setupDeviceAndProduce(caps);
    for (const p of ack.existingProducers ?? []) {
      //await this.onNewProducer(p as NewProducerEvent);
    }
    this.connected.set(true);
    this.error.set(null);
  } catch (err) {
    this.error.set(err instanceof Error ? err.message : 'Failed to restore call after reconnect.');
    this.connected.set(false);
  }
  }

  /** Tear down everything. Idempotent. */
  async stop(): Promise<void> {
    this.teardownMediaObjects();
    this.remotePeers.set([]);
    this.connected.set(false);
    this.localStream = null;
  }

  private teardownMediaObjects(): void {
    for (const p of Object.values(this.localProducers)) {
      if (p && !p.closed) p.close();
    }
    this.localProducers = {};

    for (const map of this.peerConsumers.values()) {
      for (const c of Object.values(map)) {
        if (c && !c.closed) c.close();
      }
    }
    this.peerConsumers.clear();

    if (this.sendTransport && !this.sendTransport.closed) this.sendTransport.close();
    if (this.recvTransport && !this.recvTransport.closed) this.recvTransport.close();
    this.sendTransport = null;
    this.recvTransport = null;
    this.device = null;
  }

  /** Detach from the ws layer's rejoin hook — call on leave/destroy so a late reconnect can't rebuild dead media objects. */
  detachRejoinHandler(): void {
    this.ws.onRejoined = null;
  }

  /** Local mute/unmute — page owns `ws.micOn` UI. */
  toggleMute(muted: boolean): void {
    const p = this.localProducers.audio;
    if (!p) return;
    if (muted) p.pause();
    else p.resume();
    this.ws.emit('pauseResume', { producerId: p.id, paused: muted });
  }

  /** Local camera off/on — page owns `ws.camOn` UI. */
  toggleCamera(off: boolean): void {
    const p = this.localProducers.video;
    if (!p) return;
    if (off) p.pause();
    else p.resume();
    this.ws.emit('pauseResume', { producerId: p.id, paused: off });
  }

  /** Incoming `newProducer` broadcast — lazily create the recv transport + consume each peer's stream. */
  async onNewProducer(p: NewProducerEvent): Promise<void> {
    try {
      const socket = this.ws.getSocket();
      if (!socket) {
        this.error.set('not connected to room');
        return;
      }
      if (!this.recvTransport) {
        const recvAck = (await socket.emitWithAck('createTransport', { direction: 'recv' })) as TransportAck;
        this.recvTransport = this.device!.createRecvTransport({
          id: recvAck.transportId,
          iceParameters: recvAck.iceParameters,
          iceCandidates: recvAck.iceCandidates,
          dtlsParameters: recvAck.dtlsParameters,
          sctpParameters: recvAck.sctpParameters,
        });
        this.attachTransportEvents(this.recvTransport, 'recv');
      }

      const canConsume = (await socket.emitWithAck('canConsume', { producerId: p.producerId })) as boolean;
      if (!canConsume) {
        return; // producer gone or incompatible — nothing to do, no error needed
      }

      const consumeAck = (await socket.emitWithAck('consume', {
  transportId: this.recvTransport.id,
  producerId: p.producerId,
  rtpCapabilities: this.device ? (this.device.recvRtpCapabilities as object) : undefined,
})) as { consumerId: string; kind: 'audio' | 'video'; rtpParameters: ms.RtpParameters };

const consumer = (await this.recvTransport.consume({
  id: consumeAck.consumerId,
  producerId: p.producerId,
  kind: consumeAck.kind,
  rtpParameters: consumeAck.rtpParameters,
})) as Consumer;

      consumer.resume();
      await socket.emitWithAck('resumeConsumer', { consumerId: consumer.id });

      this.upsertPeer(p.producerSocketId, p.kind, consumer);
      this.rememberConsumer(p.producerSocketId, p.kind, consumer);
    } catch (err) {
      this.error.set(err instanceof Error ? err.message : String(err));
    }
  }

  /** Incoming `pauseState` broadcast from another peer. */
  onPauseState(p: PauseStateEvent): void {
    this.remotePeers.update((list) =>
      list.map((peer) => {
        if (peer.socketId !== p.producerSocketId) return peer;
        if (p.kind === 'audio') return { ...peer, muted: p.paused };
        return { ...peer, cameraOn: !p.paused };
      }),
    );
  }

  /** Incoming `leftRoom` / `trackended` cleanup for one peer. */
  onPeerLeft(peerId: string): void {
    for (const kind of ['audio', 'video'] as const) {
      const map = this.peerConsumers.get(peerId);
      const c = map?.[kind];
      if (c && !c.closed) c.close();
      if (map) delete map[kind];
      if (map && !map.audio && !map.video) this.peerConsumers.delete(peerId);
    }
    this.remotePeers.update((list) => list.filter((peer) => peer.socketId !== peerId));
  }

  // ---------- internal ----------

  private attachTransportEvents(transport: Transport, label: string): void {
    const socket = this.ws.getSocket();
    transport.on('connect', (data: { dtlsParameters: ms.DtlsParameters }, callback: () => void, errback: (e: Error) => void) => {
      if (!socket) {
        errback(new Error('not connected'));
        return;
      }
      socket
        .emitWithAck('connectTransport', { transportId: transport.id, dtlsParameters: data.dtlsParameters })
        .then(callback)
        .catch(errback);
    });
    transport.on('produce', (opts: { kind: 'audio' | 'video'; rtpParameters: ms.RtpParameters; appData?: object }, cb: (r: { id: string }) => void, eb: (e: Error) => void) => {
      if (!socket) {
        eb(new Error('not connected'));
        return;
      }
      socket
        .emitWithAck('produce', {
          transportId: transport.id,
          kind: opts.kind,
          rtpParameters: opts.rtpParameters,
          appData: opts.appData,
        })
        .then((r) => cb(r as { id: string }))
        .catch(eb);
    });
    transport.on('connectionstatechange', (state: string) => {
      if (state === 'failed') {
        this.error.set(`${label} transport failed`);
        if (!transport.closed) transport.close();
      }
    });
  }

  private upsertPeer(socketId: string, kind: 'audio' | 'video', consumer: Consumer) {
    const existing = this.remotePeers().find((peer) => peer.socketId === socketId);
    const map = this.peerConsumers.get(socketId) ?? {};
    map[kind] = consumer;

    const tracks: MediaStreamTrack[] = kind === 'audio'
      ? [consumer.track, ...(map.video?.track ? [map.video.track] : [])]
      : [consumer.track, ...(map.audio?.track ? [map.audio.track] : [])];
    const stream = new MediaStream(tracks);
    const name = this.ws.peerName(socketId);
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

  private rememberConsumer(socketId: string, kind: 'audio' | 'video', consumer: Consumer) {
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

  private rebuildPeerStream(socketId: string) {
    const map = this.peerConsumers.get(socketId);
    const tracks: MediaStreamTrack[] = [];
    if (map?.audio?.track) tracks.push(map.audio.track);
    if (map?.video?.track) tracks.push(map.video.track);
    const stream = tracks.length ? new MediaStream(tracks) : null;
    this.remotePeers.update((list) => list.map((peer) => (peer.socketId === socketId ? { ...peer, stream } : peer)));
  }
  // add to CallMediasoupService
  localPreviewStream(): MediaStream | null {
    return this.localStream;
  }
}