/**
 * Request shapes for the launch console (P11.8, #1202).
 *
 * `mode` is a closed enum and has no default. A typo must not open the real
 * launch when somebody meant to rehearse it, so an absent or unknown mode is a
 * 400, never "launch".
 */
import { z } from 'zod';

export const OpenLaunchBody = z.object({
    mode: z.enum(['launch', 'rehearsal']),
});

export const RollbackLaunchBody = z.object({
    /** Why, in the operator's words. Recorded verbatim in the `launch` chain. */
    reason: z.string().trim().min(1).max(500),
});
