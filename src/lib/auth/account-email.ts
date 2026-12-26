import prisma from '@/lib/prisma';

/**
 * The signed-in person's own email address, or null when the account has none.
 *
 * A browser session carries it. A bearer session deliberately does not (see
 * `resolveBearerSession`), so for the phone it is read from the person's own
 * `User` row, by the id the session authenticated. Never from the request.
 *
 * An erased account keeps its row with an unroutable placeholder address, which
 * is not an address the person has, so it answers null.
 */
export async function accountEmailOf(user: {
    id: string;
    email?: string | null;
}): Promise<string | null> {
    if (user.email) return user.email;
    const row = await prisma.user.findUnique({
        where: { id: user.id },
        select: { email: true, pseudonymisedAt: true },
    });
    if (!row || row.pseudonymisedAt) return null;
    return row.email || null;
}
