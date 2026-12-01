import type { AccessCheck as SharedAccessCheck } from '@mediasoup/shared';

/** Room-access outcome — shared with the websocket server via `@mediasoup/shared`. */
export type AccessCheck = SharedAccessCheck;

export interface SessionStore {
  /** Creates a room under `code`. Returns `false` when the code was already claimed by a concurrent creator (callers regenerate). */
  create(sessionId: string, data: { code: string; hostParticipantId: string; expiresAt: number; roomName: string }, invites: string[], ttlSeconds: number): Promise<boolean>;
  get(code: string): Promise<{ sessionId: string; code: string; hostParticipantId: string; roomName: string; invites: Set<string>; expiresAt: number } | null> ;
  updateInvites(code: string, loginKeys: string[]): Promise<number>;
  hasInvite(participantId: string, code: string): Promise<AccessCheck>;
}
