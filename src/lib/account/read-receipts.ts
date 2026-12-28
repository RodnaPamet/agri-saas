/**
 * The caller's own «Видяно» switch (OD19, #3859).
 *
 * On `User`, not per farm: a direct conversation is between two people and has
 * no farm. What the switch DOES is in `usecases/direct-messages.ts`; this only
 * stores it.
 */
import { prisma } from '@/lib/prisma';
import { z } from 'zod';

/**
 * The key is REQUIRED: a misspelled one must be a 400, never a 200 that left a
 * person believing they had turned receipts off. Unknown keys are ignored, so
 * a newer client keeps working against an older server.
 */
export const ReadReceiptsSchema = z.object({ enabled: z.boolean() });

export async function updateOwnReadReceipts(
    userId: string,
    enabled: boolean,
): Promise<{ enabled: boolean }> {
    const updated = await prisma.user.update({
        where: { id: userId },
        data: { readReceiptsEnabled: enabled },
        select: { readReceiptsEnabled: true },
    });
    return { enabled: updated.readReceiptsEnabled };
}
