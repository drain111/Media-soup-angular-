/**
 * Protocol model for the video-call room: every type that crosses the
 * socket.io wire (joins, chat) or that the mediasoup transport handshake
 * carries (transports, producers, consumers). Single source of truth —
 * services and components import from here, off the wire.
 */

/** Our own session id, set from the joinRoom ack. */
export type JoinState = 'disconnected' | 'connecting' | 'joined' | 'fail';

/** A peer in the room (server broadcast) — id + display name. */
export interface ServerPeerInfo {
  id: string;
  name: string;
}

/** A chat message — mirrors the server's `ChatMessage` (send/receive). */
export interface ChatMessage {
  id: string;
  authorId: string;
  name: string;
  text: string;
  ts: number;
}

/** The ack returned by `joinRoom` — the authoritative room snapshot. */
export interface JoinAck {
  id: string;
  name: string;
  count: number;
  rtpCapabilities?: object;
  peers: ServerPeerInfo[];
  existingProducers: Record<string, unknown>[];
  chat?: ChatMessage[];
}

// ---- mediasoup transport handshake ---------------------------------------

/** What the server returns for `createTransport`. */
export interface TransportAck {
  transportId: string;
  iceParameters: object;
  iceCandidates: object[];
  dtlsParameters: object;
  sctpParameters?: object;
}

/** What the server returns for `consume`. */
export interface ConsumeAck {
  consumerId: string;
  kind: 'audio' | 'video';
  rtpParameters: object;
}

/** What the server returns for `produce`. */
export interface ProduceAck {
  id: string;
}

// ---- command payloads (client -> server) ---------------------------------

export interface CreateTransportCmd {
  direction: 'send' | 'recv';
}

export interface ConnectTransportCmd {
  transportId: string;
  dtlsParameters: object;
}

export interface ProduceCmd {
  transportId: string;
  kind: 'audio' | 'video';
  rtpParameters: object;
  appData?: object;
}

export interface CanConsumeCmd {
  producerId: string;
}

export interface ConsumeCmd {
  transportId: string;
  producerId: string;
  rtpCapabilities?: object;
}

export interface ResumeConsumerCmd {
  consumerId: string;
}

export interface PauseResumeCmd {
  producerId: string;
  paused: boolean;
}

export interface CloseProducerCmd {
  producerId: string;
}

export interface ChatSendCmd {
  text: string;
}

// ---- event payloads (server -> client) -----------------------------------

/** `newProducer` broadcast — a peer is producing a new media track. */
export interface NewProducerEvent {
  producerId: string;
  producerSocketId: string;
  kind: 'audio' | 'video';
  rtpParameters: object;
  appData?: object;
}

/** `pauseState` broadcast — a peer paused/resumed their producer. */
export interface PauseStateEvent {
  producerId: string;
  producerSocketId: string;
  kind: 'audio' | 'video';
  paused: boolean;
}

/** `producerClosed` broadcast — a peer closed a single producer (e.g. stopped a screen share). */
export interface ProducerClosedEvent {
  producerId: string;
  producerSocketId: string;
}

/** `leftRoom` broadcast — a peer's socket id. */
export type LeftRoomEvent = string;
