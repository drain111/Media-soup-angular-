/** Shared identity / room-access types used by both apps. */

/** What a verified session cookie carries; also the minimal user shape exposed by the API. */
export interface SessionUser {
  id: string; // "<provider>:<subject>"
  loginKey: string; // lowercase
  name?: string;
}

/** Outcome of a room access check (host/invited/not-invited/unknown/expired). */
export type AccessCheck =
  | { allowed: true; reason: 'host' | 'invited'; roomName: string }
  | { allowed: false; reason: 'unknown' | 'expired' | 'notInvited' };
