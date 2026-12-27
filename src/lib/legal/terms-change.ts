/**
 * Is this person asked again because the terms CHANGED (#3846), rather than for
 * the first time? The website's page and `GET /api/auth/terms` say so by this one
 * read. False when it cannot be known: the acceptance recorded is the same either way.
 */
import { isTermsChange } from './terms';
import prisma from '@/lib/prisma';

export async function termsChangedFor(userId: string): Promise<boolean> {
    const stored = await prisma.user
        .findUnique({ where: { id: userId }, select: { acceptedTermsAt: true, acceptedTermsVersion: true } })
        .catch(() => null);
    return isTermsChange(stored);
}
