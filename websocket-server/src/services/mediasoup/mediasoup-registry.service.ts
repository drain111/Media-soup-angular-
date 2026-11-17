import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import * as mediasoup from 'mediasoup';
import type * as ms from 'mediasoup/types';

type Direction = 'send' | 'recv';

interface TransportEntry {
    transport: ms.WebRtcTransport;
    socketId: string;
    roomCode: string;
    direction: Direction;
}

interface ProducerEntry {
    producer: ms.Producer;
    socketId: string;
    roomCode: string;
}
interface ConsumerEntry {
    consumer: ms.Consumer;
    socketId: string;
    roomCode: string;
}

/**
 * Owns ALL mediasoup server-side objects (worker, webRtcServers, routers,
 * transports, producers, consumers) and their lifecycle. No socket.io
 * knowledge lives in here except the socketId string used for bookkeeping —
 * signalling/emission belongs to MediasoupService.
 *
 * Pin = mediasoup@3.27.1 ("Worker" API): everything is async, a
 * WebRtcServer must exist per listening endpoint, and ONE WebRtcTransport
 * can both produce and consume. We still create one transport per
 * (socket, direction) pair so the wire contract (separate transportId for
 * send vs recv) stays true.
 */
@Injectable()
export class MediasoupRegistryService implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(MediasoupRegistryService.name);

    private worker: ms.Worker | null = null;
    private initPromise: Promise<void> | null = null;

    private readonly webRtcServers = new Map<string, ms.WebRtcServer>();
    private readonly routers = new Map<string, ms.Router>();
    private readonly transports = new Map<string, TransportEntry>();
    private readonly producers = new Map<string, ProducerEntry>();
    private readonly consumers = new Map<string, ConsumerEntry>();

    private readonly announceIp = process.env['MEDIASOUP_ANNOUNCE_IP'] ?? '127.0.0.1';
    private readonly portRange = { min: 40000, max: 49999 };

    onModuleInit(): void {
        void this.ensureWorker();
    }

    async onModuleDestroy(): Promise<void> {
        if (this.initPromise) {
            await this.initPromise;
        }
        if (this.worker && !this.worker.closed) {
            this.worker.close();
        }
    }
    //done so that the second person can get whoever was already in the room's video and audio
    getProducersInRoom(roomCode: string): Array<{ producer: ms.Producer; socketId: string }> {
        return Array.from(this.producers.values())
            .filter((e) => e.roomCode === roomCode && !e.producer.closed)
            .map((e) => ({ producer: e.producer, socketId: e.socketId }));
    }
    private async ensureWorker(): Promise<ms.Worker> {
        if (this.worker) return this.worker;
        if (!this.initPromise) {
            this.initPromise = this.createWorker();
        }
        await this.initPromise;
        if (!this.worker) throw new Error('mediasoup worker failed to start');
        return this.worker;
    }

    private async createWorker(): Promise<void> {
        const worker = await mediasoup.createWorker({ logLevel: 'warn' });
        worker.on('died', (err: Error) => {
            this.logger.error(`mediasoup worker died: ${err.message}`);
        });
        this.worker = worker;
        this.logger.log(`mediasoup worker started (v${mediasoup.version}, pid ${worker.pid})`);
    }

    private listenInfo(): ms.TransportListenInfo {
        return {
            protocol: 'udp',
            ip: this.announceIp,
            announcedIp: this.announceIp,
            portRange: this.portRange,
        };
    }

    async getOrCreateWebRtcServer(roomCode: string): Promise<ms.WebRtcServer> {
        const existing = this.webRtcServers.get(roomCode);
        if (existing && !existing.closed) return existing;
        const worker = await this.ensureWorker();
        const srv = await worker.createWebRtcServer({ listenInfos: [this.listenInfo()] });
        this.webRtcServers.set(roomCode, srv);
        srv.on('@close', () => this.webRtcServers.delete(roomCode));
        return srv;
    }

    async getOrCreateRouter(roomCode: string): Promise<ms.Router> {
        const existing = this.routers.get(roomCode);
        if (existing && !existing.closed) return existing;
        await this.getOrCreateWebRtcServer(roomCode);
        const worker = await this.ensureWorker();
        const mediaCodecs: ms.RouterRtpCodecCapability[] = [
            { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
            { kind: 'audio', mimeType: 'audio/PCMU', clockRate: 8000, channels: 1 },
            { kind: 'audio', mimeType: 'audio/PCMA', clockRate: 8000, channels: 1 },
            { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 },
            { kind: 'video', mimeType: 'video/VP9', clockRate: 90000 },
            {
                kind: 'video',
                mimeType: 'video/H264',
                clockRate: 90000,
                parameters: { 'packetization-mode': 1, 'profile-level-id': '4d0032', 'level-asymmetry-allowed': 1 },
            },
        ];
        const router = await worker.createRouter({ mediaCodecs });
        this.routers.set(roomCode, router);
        router.observer.on('close', () => this.routers.delete(roomCode));
        this.logger.log(`router created for room ${roomCode} (${router.id})`);
        return router;
    }

    getRouter(roomCode: string): ms.Router | undefined {
        const r = this.routers.get(roomCode);
        return r && !r.closed ? r : undefined;
    }

    async createTransport(roomCode: string, direction: Direction, socketId: string): Promise<ms.WebRtcTransport> {
        await this.getOrCreateRouter(roomCode);
        const forSocket = Array.from(this.transports.values()).filter((e) => e.socketId === socketId && e.direction === direction);
        //If forSocket[0].transport.closed is true (the old transport died/closed but the entry 
        // hasn’t been cleaned from the map yet — @close listener is async-registered via .on(), 
        // so there could be a brief window), this check falls through and creates a second 
        // transport for the same (socketId, direction) pair — but the stale closed entry is 
        // still sitting in this.transports under its own (different) id, never cleaned. 
        // Not catastrophic (it’ll get swept up eventually when cleanupSocket runs, 
        // since it’s keyed by socketId not transport id), but worth knowing this is 
        // a theoretical leak window rather than a clean invariant
        if (forSocket.length > 0 && !forSocket[0].transport.closed) return forSocket[0].transport;
        const router = this.routers.get(roomCode);
        const srv = this.webRtcServers.get(roomCode);
        if (!router || !srv) throw new Error(`missing router/webRtcServer for room ${roomCode}`);
        const transport = await router.createWebRtcTransport({ webRtcServer: srv });
        this.transports.set(transport.id, { transport, socketId, roomCode, direction });
        void transport.on('@close', () => this.transports.delete(transport.id));
        //slop code
        /*transport.observer.on('newproducer', (producer: ms.Producer) => {
            this.producers.set(producer.id, { producer, socketId, roomCode });
        });
        transport.observer.on('newconsumer', (consumer: ms.Consumer) => {
            this.consumers.set(consumer.id, {consumer, socketId, roomCode });
        });*/
        return transport;
    }

    getTransport(socketId: string, direction: Direction): ms.WebRtcTransport | undefined {
        const entry = Array.from(this.transports.values()).find((e) => e.socketId === socketId && e.direction === direction);
        return entry && !entry.transport.closed ? entry.transport : undefined;
    }

    getTransportById(transportId: string): ms.WebRtcTransport | undefined {
        const entry = this.transports.get(transportId);
        return entry && !entry.transport.closed ? entry.transport : undefined;
    }

    getTransportEntry(transportId: string): TransportEntry | undefined {
        return this.transports.get(transportId);
    }

    addProducer(producer: ms.Producer, socketId: string, roomCode: string): void {
        this.producers.set(producer.id, { producer, socketId, roomCode });
        void producer.on('@close', () => this.producers.delete(producer.id));
        void producer.on('transportclose', () => this.producers.delete(producer.id));
    }

    getProducer(producerId: string): ms.Producer | null {
        const e = this.producers.get(producerId);
        return e && !e.producer.closed ? e.producer : null;
    }

    getProducerMeta(producerId: string): { socketId: string; roomCode: string } | undefined {
        return this.producers.get(producerId);
    }

    addConsumer(consumer: ms.Consumer, socketId: string, roomCode: string): void {
        this.consumers.set(consumer.id, { consumer, socketId, roomCode });
        void consumer.on('producerclose', () => this.consumers.delete(consumer.id));
        void consumer.on('@close', () => this.consumers.delete(consumer.id));
    }

    getConsumer(consumerId: string): ms.Consumer | null {
        const e = this.consumers.get(consumerId);
        return e && !e.consumer.closed ? e.consumer : null;
    }

    /** Close everything owned by one socket (its transports + its producers). Consumers die with their transports. */
    cleanupSocket(socketId: string): void {
        const producersForSocket = Array.from(this.producers.values())
            .filter((e) => e.socketId === socketId)
            .map((e) => e.producer);
        for (const p of producersForSocket) {
            if (!p.closed) {
                p.close();
            }
            this.producers.delete(p.id);
        }
        const transportIds = Array.from(this.transports.entries())
            .filter(([, e]) => e.socketId === socketId)
            .map(([id]) => id);
        for (const id of transportIds) {
            const entry = this.transports.get(id);
            if (entry && !entry.transport.closed) entry.transport.close();
            this.transports.delete(id);
        }
    }

    /** Close all media state for a room, then its router and webRtcServer. */
    cleanupRoom(roomCode: string): void {
        for (const [id, e] of Array.from(this.consumers.entries())) {
            if (e.roomCode === roomCode) {
                if (!e.consumer.closed) e.consumer.close();
                this.consumers.delete(id);
            }
        }
        for (const e of Array.from(this.producers.values())) {
            if (e.roomCode === roomCode) {
                if (!e.producer.closed) e.producer.close();
                this.producers.delete(e.producer.id);
            }
        }
        for (const [id, e] of Array.from(this.transports.entries())) {
            if (e.roomCode === roomCode) {
                if (!e.transport.closed) e.transport.close();
                this.transports.delete(id);
            }
        }
        const router = this.routers.get(roomCode);
        if (router && !router.closed) router.close();
        this.routers.delete(roomCode);
        const srv = this.webRtcServers.get(roomCode);
        if (srv && !srv.closed) srv.close();
        this.webRtcServers.delete(roomCode);
    }
}
