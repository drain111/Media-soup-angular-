/**
 * Protocol model for the video-call room: every type that crosses the
 * socket.io wire (joins, chat) or that the mediasoup transport handshake
 * carries (transports, producers, consumers). Single source of truth —
 * services and components import from here, off the wire.
 */

/** Our own session id, set from the joinRoom ack. */
export type JoinState = 'disconnected' | 'connecting' | 'joined' | 'fail' | 'deleted';

/** A peer in the room (server broadcast) — id + display name. */
export interface ServerPeerInfo {
  id: string;
  name: string;
  /** The peer's loginKey — admin actions (kick/mute) target this, not the socket id. */
  loginKey?: string;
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
  /** True when this user is the room's creator (host) — unlocks moderation controls. */
  isAdmin: boolean;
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

// ---- admin moderation commands (client -> server) --------------------------

export interface AdminTargetCmd {
  loginKey: string;
}

export interface AdminInviteCmd {
  loginKeys: string[];
}

export type LockKind = 'mic' | 'cam' | 'screen';

/** `admin:toggleLock` — flip one lock (per peer or room-wide). */
export interface AdminToggleLockCmd {
  kind: LockKind;
  scope: 'peer' | 'all';
  loginKey?: string;
}

/** `admin:toggleLock` ack — final locked loginKeys for the flipped kind. */
export interface AdminToggleLockAck {
  ok: boolean;
  locked: boolean;
  loginKeys: string[];
}

export interface AdminTargetAck {
  ok: boolean;
}

/** `admin:*All` ack — the room's final locked loginKeys for the flipped kind. */
export interface AdminAllAck {
  [kind: string]: string[];
}

export interface AdminInviteAck {
  count: number;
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

/** `roomDeleted` broadcast — the host deleted the room. */
export interface RoomDeletedEvent {
  by: string;
}

/** `lockState` broadcast — the room's final HARD-lock state for one lock kind. */
export interface LockStateEvent {
  kind: LockKind;
  loginKeys: string[];
}
