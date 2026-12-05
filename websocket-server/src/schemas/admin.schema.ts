import { z } from 'zod';
import { stripText } from '@mediasoup/shared';

export const MAX_LOGIN_KEY = 100;

const loginKey = z
  .string()
  .transform(stripText)
  .pipe(z.string().min(1, 'loginKey is required').max(MAX_LOGIN_KEY));

/** Body for admin:mute / admin:camOff / admin:screenOff / admin:unmute / admin:kick. */
export const adminTargetSchema = z.object({ loginKey });

/** Body for admin:invite. */
export const adminInviteSchema = z.object({
  loginKeys: z.array(loginKey).min(1, 'At least one loginKey is required').max(50),
});

/**
 * Body for admin:toggleLock — one per-peer toggle used for mute/cam/screen,
 * so the buttons can flip (mute ⇄ unmute, cam off ⇄ on, screen off ⇄ on)
 * instead of only locking. `scope: 'all'` locks everyone in the room except
 * the host for that kind in one round-trip.
 *
 * `loginKey` is OPTIONAL: it is required for `scope: 'peer'` (the gateway's
 * handler falls back to the caller when absent) but never sent for
 * `scope: 'all'` — a required field there made every *-all button fail
 * Zod validation before it ever reached the service.
 */
export const adminToggleLockSchema = z.object({
  kind: z.enum(['mic', 'cam', 'screen']),
  scope: z.enum(['peer', 'all']).default('peer'),
  loginKey: loginKey.optional(),
});

export type AdminTargetInput = z.infer<typeof adminTargetSchema>;
export type AdminInviteInput = z.infer<typeof adminInviteSchema>;
export type AdminToggleLockInput = z.infer<typeof adminToggleLockSchema>;