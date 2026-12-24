/**
 * What a reviewer sends about a farm's identity claim.
 *
 * Shared by the two doors onto the review, the keyed one for scripts and the
 * session one for the console, and by the spec that documents them.
 */
import { FarmIdentityDocumentKind } from '@prisma/client';

import type { SuppliedNumber } from '@/app-layer/usecases/farm-identity-review';
import { z } from '@/lib/openapi/zod';

/**
 * The number the reviewer found, as a STRING. Never a number: a 13-digit ЕИК
 * exceeds the safe integer range for exact arithmetic, and a leading zero would
 * be eaten by a numeric round-trip.
 *
 * Exactly one of the two, the one the claim's `kind` names. `documentSeen` goes
 * with a УРН, because there is no register to have looked it up in.
 */
export const VerifyFarmClaimSchema = z
    .object({
        eik: z.string().trim().min(1).max(32).optional().openapi({
            description: 'For a claim of `kind: EIK`: the ЕИК found in the commercial register.',
        }),
        urn: z.string().trim().min(1).max(40).optional().openapi({
            description:
                'For a claim of `kind: URN`: the УРН read from the document the farmer showed. Spaces are ignored. An ЕГН typed here is refused as `URN_LOOKS_LIKE_EGN` and kept nowhere.',
        }),
        documentSeen: z.nativeEnum(FarmIdentityDocumentKind).optional().openapi({
            description:
                'Required with `urn`. The kind of document only; there is no field for a copy of it or for any other number on it.\n\n' +
                '- `DFZ_DOCUMENT`: a document from Държавен фонд „Земеделие“\n' +
                '- `REGISTRATION_CARD`: the registration card of an agricultural producer\n' +
                '- `OTHER_OFFICIAL_DOCUMENT`: another official document that shows the УРН',
        }),
    })
    .strip()
    .refine((b) => (b.eik === undefined) !== (b.urn === undefined), 'Send either eik or urn.')
    .refine((b) => b.urn === undefined || b.documentSeen !== undefined, {
        path: ['documentSeen'],
        message: 'documentSeen goes with urn.',
    });

/** The body as the usecase takes it. */
export function suppliedNumber(body: z.infer<typeof VerifyFarmClaimSchema>): SuppliedNumber {
    return body.urn !== undefined && body.documentSeen !== undefined
        ? { urn: body.urn, documentSeen: body.documentSeen }
        : { eik: body.eik ?? '' };
}

/** Why a DISPUTED claim, or a VERIFIED УРН, goes back to PENDING. For the audit trail only. */
export const ReopenFarmClaimSchema = z.object({ reason: z.string().trim().min(1).max(500) }).strip();
