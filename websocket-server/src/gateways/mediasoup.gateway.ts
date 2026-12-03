import {
  WebSocketGateway,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import type { Socket } from 'socket.io';
import { UseGuards } from '@nestjs/common';
import { InRoomGuard } from '../guards/in-room.guard.js';
import { CreateTransportDto, ConnectTransportDto } from '../dto/mediasoup/transport.dto.js';
import { ProduceDto } from '../dto/mediasoup/produce.dto.js';
import { CanConsumeDto, ConsumeDto } from '../dto/mediasoup/consume.dto.js';
import { PauseResumeDto } from '../dto/mediasoup/pause.dto.js';
import { ResumeConsumerDto } from '../dto/mediasoup/resume-consumer.dto.js';
import { CloseProducerDto } from '../dto/mediasoup/close-producer.dto.js';
import { MediasoupService } from '../services/mediasoup/mediasoup.service.js';

/**
 * Thin signalling layer over `MediasoupService` for the mediasoup wire
 * events (createTransport, produce, canConsume, consume, connectTransport,
 * resumeConsumer, pauseResume). Each handler is a one-line dispatch to the
 * service — the service owns roomOf(), the registry lookup, and the mediasoup
 * object graph; the gateway just wires the DTO into the socket.
 *
 * InRoomGuard runs on every handler: only joined sockets reach the service.
 */
@WebSocketGateway()
export class MediasoupGateway {
  constructor(private readonly mediasoup: MediasoupService) {}

  @UseGuards(InRoomGuard)
  @SubscribeMessage('createTransport')
  handleCreateTransport(@ConnectedSocket() socket: Socket, @MessageBody() payload: CreateTransportDto) {
    return this.mediasoup.handleCreateTransport(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('produce')
  handleProduce(@ConnectedSocket() socket: Socket, @MessageBody() payload: ProduceDto) {
    return this.mediasoup.handleProduce(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('canConsume')
  handleCanConsume(@ConnectedSocket() socket: Socket, @MessageBody() payload: CanConsumeDto) {
    return this.mediasoup.handleCanConsume(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('consume')
  handleConsume(@ConnectedSocket() socket: Socket, @MessageBody() payload: ConsumeDto) {
    return this.mediasoup.handleConsume(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('connectTransport')
  handleConnectTransport(@ConnectedSocket() socket: Socket, @MessageBody() payload: ConnectTransportDto) {
    return this.mediasoup.handleConnectTransport(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('resumeConsumer')
  handleResumeConsumer(@ConnectedSocket() socket: Socket, @MessageBody() payload: ResumeConsumerDto) {
    return this.mediasoup.handleResumeConsumer(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('pauseResume')
  handlePauseResume(@ConnectedSocket() socket: Socket, @MessageBody() payload: PauseResumeDto) {
    return this.mediasoup.handlePauseResume(socket, payload);
  }

  @UseGuards(InRoomGuard)
  @SubscribeMessage('closeProducer')
  handleCloseProducer(@ConnectedSocket() socket: Socket, @MessageBody() payload: CloseProducerDto) {
    return this.mediasoup.handleCloseProducer(socket, payload);
  }
}
