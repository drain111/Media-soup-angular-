import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import type { Socket } from 'socket.io';
import type * as ms from 'mediasoup/types';
import { MediasoupRegistryService } from './mediasoup-registry.service.js';
import { RoomLocksService, type LockKind } from '../room-locks.service.js';
import { CreateTransportDto, ConnectTransportDto } from '../../dto/mediasoup/transport.dto.js';
import { ProduceDto } from '../../dto/mediasoup/produce.dto.js';
import { CanConsumeDto, ConsumeDto } from '../../dto/mediasoup/consume.dto.js';
import { PauseResumeDto } from '../../dto/mediasoup/pause.dto.js';
import { ResumeConsumerDto } from '../../dto/mediasoup/resume-consumer.dto.js';
import { CloseProducerDto } from '../../dto/mediasoup/close-producer.dto.js';
import { type SessionUser } from '@mediasoup/shared';

@Injectable()
export class MediasoupService {
    private readonly logger = new Logger(MediasoupService.name);

    constructor(
        private readonly registry: MediasoupRegistryService,
        private readonly locks: RoomLocksService,
    ) {}

    private roomOf(socket: Socket): string {
        const room = socket.data?.room;
        if (typeof room !== 'string' || !room) {
            throw new BadRequestException('Not joined to a room');
        }
        return room;
    }

    getOrCreateRouter(roomCode: string): Promise<ms.Router> {
        return this.registry.getOrCreateRouter(roomCode);
    }

    cleanupRoom(roomCode: string): void {
        this.registry.cleanupRoom(roomCode);
    }

    async handleCreateTransport(socket: Socket, payload: CreateTransportDto): Promise<Record<string, unknown>> {
        const room = this.roomOf(socket);
        const transport = await this.registry.createTransport(room, payload.direction, socket.id);
        this.logger.log(`created transport ${transport.id} (${payload.direction}) for socket ${socket.id} in ${room}`);
        return {
            transportId: transport.id,
            iceParameters: transport.iceParameters,
            iceCandidates: transport.iceCandidates,
            dtlsParameters: transport.dtlsParameters,
            sctpParameters: transport.sctpParameters,
        };
    }
    //Is this true??
    /*
    async handleGetProducers(_socket: Socket): Promise<Array<{ producerId: string; kind: string; rtpParameters: object; socketId: string }>> {
        return this.registry.getExistingProducersForNewJoiner();
    }
*/
    async handleConnectTransport(socket: Socket, payload: ConnectTransportDto): Promise<{ ok: boolean }> {
        const room = this.roomOf(socket);
        const transport = this.registry.getTransportById(payload.transportId);
        if (!transport) {
            throw new BadRequestException(`Unknown transport ${payload.transportId}`);
        }
        // mediasoup 3.x (the pinned Server) requires the DTLS role/fingerprint
        // exchange before produce/consume succeed. The client fires its
        // `connect` event once per transport; this handler answers it.
        await transport.connect({ dtlsParameters: payload.dtlsParameters as ms.DtlsParameters });
        this.logger.log(`transport ${transport.id} connected by socket ${socket.id} in ${room}`);
        return { ok: true };
    }

    async handleCanConsume(_socket: Socket, payload: CanConsumeDto): Promise<boolean> {
        return this.registry.getProducer(payload.producerId) !== null;
    }

    async handleProduce(socket: Socket, payload: ProduceDto): Promise<Record<string, unknown>> {
        const room = this.roomOf(socket);
        const transport = this.registry.getTransportById(payload.transportId);
        if (!transport) {
            throw new BadRequestException(`Unknown transport ${payload.transportId}`);
        }
        const producer = await transport.produce({
            kind: payload.kind,
            rtpParameters: payload.rtpParameters as ms.RtpParameters,
            appData: (payload.appData ?? {}) as Record<string, unknown>,
        });
        this.registry.addProducer(producer, socket.id, room);
        // HARD-lock enforcement for the rejoin case: if this user's track kind
        // is locked by the host, never relay the freshly-produced track.
        const locked = await this.isProducerLocked(socket, producer);
        if (locked) {
            void producer.pause();
            this.logger.log(`producer ${producer.id} (${producer.kind}) auto-paused — locked by host`);
        }
        // Notify the rest of the room. Plain object literal — socket.io serializes it reliably.
        socket.to(room).emit('newProducer', {
            producerId: producer.id,
            producerSocketId: socket.id,
            kind: producer.kind,
            rtpParameters: producer.rtpParameters,
            appData: producer.appData,
            ...(locked ? { paused: true } : {}),
        });
        this.logger.log(`producer ${producer.id} (${producer.kind}) created by socket ${socket.id} in ${room}`);
        // mediasoup-client reads `ack.id` from the produce ack (it becomes the
        // client Producer's id) — `producerId` alone was ignored and left every
        // client producer with id === undefined.
        return {
            id: producer.id,
            producerId: producer.id,
            kind: producer.kind,
            rtpParameters: producer.rtpParameters,
            appData: producer.appData,
        };
    }

    async handleConsume(socket: Socket, payload: ConsumeDto): Promise<Record<string, unknown>> {
        const room = this.roomOf(socket);
        const producer = this.registry.getProducer(payload.producerId);
        if (!producer) {
            throw new BadRequestException(`Unknown producer ${payload.producerId}`);
        }
        const transport = this.registry.getTransportById(payload.transportId);
        if (!transport) {
            throw new BadRequestException(`Unknown transport ${payload.transportId}`);
        }
        const router = this.registry.getRouter(room);
        if (!router) {
            throw new BadRequestException(`No router for room ${room}`);
        }
        // The client's `device.rtpCapabilities` is what `canConsume` needs;
        // fall back to the router's own capabilities if it wasn't sent.
        const caps = (payload.rtpCapabilities ?? router.rtpCapabilities) as ms.RtpCapabilities;
        // mediasoup-client 3.x requires the server to have run canConsume with
        // the consumer-side capabilities before consume(). The client's
        // device.rtpCapabilities is what that check needs; fall back to the
        // router's own capabilities if the client didn't send them.
        if (!router.canConsume({ producerId: producer.id, rtpCapabilities: caps })) {
            throw new BadRequestException(`cannot consume producer ${producer.id}`);
        }
        const consumer = await transport.consume({
            producerId: producer.id,
            rtpCapabilities: caps,
            paused: true,
        });
        this.registry.addConsumer(consumer, socket.id, room);
        this.logger.log(`consumer ${consumer.id} for producer ${producer.id} by socket ${socket.id} in ${room}`);
        return {
            consumerId: consumer.id,
            producerId: producer.id,
            kind: producer.kind,
            rtpParameters: consumer.rtpParameters,
            paused: true,
            appData: producer.appData,
        };
    }
    //done so that the second person can get whoever was already in the room's video and audio

    getExistingProducers(roomCode: string, excludeSocketId: string): Array<Record<string, unknown>> {
        return this.registry
            .getProducersInRoom(roomCode)
            .filter((e : { producer: ms.Producer; socketId: string }) => e.socketId !== excludeSocketId)
            .map((e) => ({
            producerId: e.producer.id,
            producerSocketId: e.socketId,
            kind: e.producer.kind,
            rtpParameters: e.producer.rtpParameters,
            appData: e.producer.appData,
        }));
    }
    async handleResumeConsumer(socket: Socket, payload: ResumeConsumerDto): Promise<{ ok: boolean }> {
        const room = this.roomOf(socket);
        const consumer = this.registry.getConsumer(payload.consumerId);
        if (!consumer) {
            throw new BadRequestException(`Unknown consumer ${payload.consumerId}`);
        }
        // The consumer was created paused:true. The client's own
        // consumer.resume() is LOCAL-ONLY (flips track.enabled) — the server
        // does not know the client resumed, so the client must round-trip.
        await consumer.resume();
        this.logger.log(`resumed consumer ${consumer.id} for socket ${socket.id} in ${room}`);
        return { ok: true };
    }

    async handlePauseResume(socket: Socket, payload: PauseResumeDto): Promise<{ ok: boolean }> {
        const room = this.roomOf(socket);
        const producer = this.registry.getProducer(payload.producerId);
        if (!producer) {
            throw new BadRequestException(`Unknown producer ${payload.producerId}`);
        }
        // HARD-lock enforcement: a locked user may never RESUME a track the
        // host has locked (and may only resume their own producers — mirroring
        // handleCloseProducer's ownership check).
        const meta = this.registry.getProducerMeta(producer.id);
        if (!payload.paused) {
            if (meta?.socketId !== socket.id) {
                throw new BadRequestException(`producer ${payload.producerId} is not owned by this socket`);
            }
            const kind = this.lockKindOfProducer(producer);
            if (kind && (await this.isLocked(socket, kind))) {
                throw new ForbiddenException('Locked by host');
            }
        }
        if (payload.paused) {
            void producer.pause();
        } else {
            void producer.resume();
        }
        socket.to(room).emit('pauseState', {
            producerId: producer.id,
            producerSocketId: meta?.socketId ?? socket.id,
            kind: producer.kind,
            paused: payload.paused,
        });
        return { ok: true };
    }

    /** Lock kind ('mic' | 'cam' | 'screen') for a producer, or null if unknown. */
    private lockKindOfProducer(producer: { kind: string; appData?: unknown }): LockKind | null {
        if (producer.kind === 'audio') return 'mic';
        const source = (producer.appData as { source?: string } | undefined)?.source;
        return source === 'screen' ? 'screen' : 'cam';
    }

    /** Whether the calling socket's user is HARD-locked for the given producer. */
    private async isProducerLocked(socket: Socket, producer: { kind: string; appData?: unknown }): Promise<boolean> {
        const room = socket.data?.room as string | undefined;
        const lk = (socket.data?.user as SessionUser | undefined)?.loginKey;
        if (!room || !lk) return false;
        const kind = this.lockKindOfProducer(producer);
        if (!kind) return false;
        return this.locks.isLocked(room, lk, kind);
    }

    /** Whether the calling socket's user is HARD-locked for the given lock kind. */
    private async isLocked(socket: Socket, kind: LockKind): Promise<boolean> {
        const room = socket.data?.room as string | undefined;
        const lk = (socket.data?.user as SessionUser | undefined)?.loginKey;
        if (!room || !lk) return false;
        return this.locks.isLocked(room, lk, kind);
    }

    /**
     * Close one producer in the room (the client has already closed its side).
     * Closes every consumer of that producer across the room — mediasoup fires
     * `producertrackended` on each, so we broadcast `producerClosed` so each
     * client closes its own matching consumer and drops the tile. Without this
     * the producer stays consumable (and in `existingProducers`) until the
     * owning socket leaves: the standard app-level stop pattern.
     */
    handleCloseProducer(socket: Socket, payload: CloseProducerDto): { ok: boolean } {
        const room = this.roomOf(socket);
        const producer = this.registry.getProducer(payload.producerId);
        if (!producer) {
            throw new BadRequestException(`Unknown producer ${payload.producerId}`);
        }
        const meta = this.registry.getProducerMeta(producer.id);
        // Only the producer's owner may close it (mirrors pauseResume's ownership).
        if (meta?.socketId !== socket.id) {
            throw new BadRequestException(`producer ${payload.producerId} is not owned by this socket`);
        }
        this.registry.closeProducer(producer.id);
        socket.to(room).emit('producerClosed', {
            producerId: producer.id,
            producerSocketId: socket.id,
        });
        this.logger.log(`producer ${producer.id} closed by socket ${socket.id} in ${room}`);
        return { ok: true };
    }

    /**
     * Close one socket's transports + producers. Called on every
     * disconnect/leave.
     *
     * Throws on failure — callers (the gateway) must see the error so they
     * can announce the socket's departure with that knowledge (e.g. log it
     * for the admin, or surface it via `exception`) rather than silently
     * announcing `leftRoom` as if everything were clean.
     */
    cleanupSocket(socketId: string): void {
        this.registry.cleanupSocket(socketId);
    }

    /** Destroy all media state + router + webRtcServer for a room. The gateway calls this only when the room becomes empty. */
    cleanupRoomIfEmpty(roomCode: string, remainingSockets: number): void {
        if (remainingSockets > 0) return;
        try {
            this.registry.cleanupRoom(roomCode);
            this.logger.log(`room ${roomCode} emptied — mediasoup state cleaned up`);
        } catch (err) {
            this.logger.error(`cleanupRoom(${roomCode}) failed: ${String(err)}`);
        }
    }
}
