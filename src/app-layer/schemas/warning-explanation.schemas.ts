import { z } from '@/lib/openapi/zod';

/** The block warnings «Обясни» can explain (#3773). */
export const WARNING_KINDS = ['SPRAY_WINDOW', 'DISEASE_RISK'] as const;
export type WarningKind = (typeof WARNING_KINDS)[number];

export const WarningExplanationRequestSchema = z
    .object({ kind: z.enum(WARNING_KINDS) })
    .openapi('WarningExplanationRequest');
