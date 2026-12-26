/**
 * What is retired the first time somebody proves they own an account's address.
 *
 * Registration is unauthenticated, so until that proof every way into the row
 * belongs to whoever created it, not to the owner of the mailbox. Called when
 * an identity provider vouches for the address (`email-verified-by-idp`) and
 * when the code from the sign-up mail is typed (`register/verify`).
 *
 * The third first proof, a password chosen from a mailed link
 * (`consumePasswordReset`), does not call this: it revokes every session on
 * any reset already, and removes the passkeys itself when the reset is the
 * first proof. On a verified account a reset leaves passkeys alone.
 *
 * The PASSWORD is the caller's half, because what replaces it differs: nothing
 * for a provider, the owner's own choice for the code.
 *
 * Takes the caller's transaction, so the proof and this land together.
 */
import type { PrismaTx } from '@/lib/db-context';

export async function retireAccessBeforeAddressProof(
    tx: PrismaTx,
    userId: string,
    at: Date,
): Promise<void> {
    await tx.passkeyCredential.deleteMany({ where: { userId } });
    await tx.userSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: at, revokedReason: 'security:address-first-verified' },
    });
    // The backstop for a token whose session row was never recorded.
    await tx.user.update({
        where: { id: userId },
        data: { sessionVersion: { increment: 1 } },
    });
}
