import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayInit,
  SubscribeMessage,
  MessageBody,
  ConnectedSocket,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { UseGuards } from '@nestjs/common';
import { HostGuard } from '../guards/host.guard.js';
import { ZodValidationPipe } from '@mediasoup/shared';
import { adminTargetSchema, adminInviteSchema, adminToggleLockSchema } from '../schemas/admin.schema.js';
import { AdminService, type LockKind } from '../services/admin.service.js';

/**
 * Host-only moderation commands. Every handler is guarded by `HostGuard`
 * (the calling socket's loginKey must match the room's `hostParticipantId`)
 * and shaped by Zod before reaching `AdminService`, which owns the business
 * logic. The gateway wires the socket.io Server into the service on init so
 * the service can fetch in-room sockets for the *-all commands.
 */
@WebSocketGateway()
export class AdminGateway implements OnGatewayInit {
  constructor(private readonly admin: AdminService) {}

  @WebSocketServer()
  server: Server;

  afterInit(): void {
    this.admin.attachServer(this.server);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:mute')
  handleMute(
    @MessageBody(new ZodValidationPipe(adminTargetSchema)) dto: { loginKey: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<{ ok: boolean }> {
    return this.admin.mute(socket.data.room as string, dto.loginKey);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:muteAll')
  handleMuteAll(@ConnectedSocket() socket: Socket): Promise<Record<string, string[]>> {
    return this.admin.muteAll(socket.data.room as string);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:camOff')
  handleCamOff(
    @MessageBody(new ZodValidationPipe(adminTargetSchema)) dto: { loginKey: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<{ ok: boolean }> {
    return this.admin.camOff(socket.data.room as string, dto.loginKey);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:camOffAll')
  handleCamOffAll(@ConnectedSocket() socket: Socket): Promise<Record<string, string[]>> {
    return this.admin.camOffAll(socket.data.room as string);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:screenOff')
  handleScreenOff(
    @MessageBody(new ZodValidationPipe(adminTargetSchema)) dto: { loginKey: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<{ ok: boolean }> {
    return this.admin.screenOff(socket.data.room as string, dto.loginKey);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:screenOffAll')
  handleScreenOffAll(@ConnectedSocket() socket: Socket): Promise<Record<string, string[]>> {
    return this.admin.screenOffAll(socket.data.room as string);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:unmute')
  handleUnmute(
    @MessageBody(new ZodValidationPipe(adminTargetSchema)) dto: { loginKey: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<{ ok: boolean }> {
    return this.admin.unmute(socket.data.room as string, dto.loginKey);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:unmuteAll')
  handleUnmuteAll(@ConnectedSocket() socket: Socket): Promise<Record<string, string[]>> {
    return this.admin.unmuteAll(socket.data.room as string);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:camOnAll')
  handleCamOnAll(@ConnectedSocket() socket: Socket): Promise<Record<string, string[]>> {
    return this.admin.camOnAll(socket.data.room as string);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:screenOnAll')
  handleScreenOnAll(@ConnectedSocket() socket: Socket): Promise<Record<string, string[]>> {
    return this.admin.screenOnAll(socket.data.room as string);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:kick')
  handleKick(
    @MessageBody(new ZodValidationPipe(adminTargetSchema)) dto: { loginKey: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<{ ok: boolean }> {
    return this.admin.kick(socket.data.room as string, dto.loginKey);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:invite')
  handleInvite(
    @MessageBody(new ZodValidationPipe(adminInviteSchema)) dto: { loginKeys: string[] },
    @ConnectedSocket() socket: Socket,
  ): Promise<{ count: number }> {
    return this.admin.invite(socket.data.room as string, dto.loginKeys);
  }

  @UseGuards(HostGuard)
  @SubscribeMessage('admin:deleteRoom')
  handleDeleteRoom(@ConnectedSocket() socket: Socket): Promise<{ ok: boolean }> {
    return this.admin.deleteRoom(socket.data.room as string);
  }

  /**
   * Reversible per-peer lock toggle for mic/cam/screen. One endpoint for all
   * three kinds — calling it twice flips back. `scope: 'all'` locks everyone
   * in the room except the host (mute-all / cam-off-all / screen-off-all).
   */
  @UseGuards(HostGuard)
  @SubscribeMessage('admin:toggleLock')
  handleToggleLock(
    @MessageBody(new ZodValidationPipe(adminToggleLockSchema))
    dto: { kind: LockKind; scope: 'peer' | 'all'; loginKey?: string },
    @ConnectedSocket() socket: Socket,
  ): Promise<{ ok: boolean; locked: boolean; loginKeys: string[] }> {
    // scope: 'all' targets everyone but the host, so a missing `loginKey` is
    // fine; scope: 'peer' without one falls back to the caller's own.
    return this.admin.toggleLock(
      socket.data.room as string,
      dto.loginKey ?? (socket.data.user as { loginKey?: string } | undefined)?.loginKey,
      dto.kind,
      dto.scope,
    );
  }
}