/**
 * Records that an identity provider vouched for a user's e-mail address
 * (#3178), and retires whatever was attached to the account before anybody
 * had proved they own that address.
 *
 * ## Why the column is written at all
 *
 * `User.emailVerified` was once written only by the e-mail code a password
 * sign-up types back, so an account created by Google or Microsoft Entra
 * carried NULL for ever and `isSlowModeAccount` read it as "never confirmed".
 * An OAuth sign-in IS that confirmation: `signIn` in `src/auth.ts` refuses a
 * provider reporting `email_verified === false`.
 *
 * ## Why the FIRST confirmation also resets the account's credentials
 *
 * Registration is unauthenticated: anybody can create a row for any address
 * and choose its password. Until the address is proved, that password belongs
 * to whoever typed it, not to the owner of the mailbox. The provider's
 * assertion is the first evidence of who the owner is, so everything chosen
 * before it goes: the password, any passkey, every live session (row and
 * `sessionVersion`), and the terms and age declarations, which are statements
 * somebody else may have made. The person is signed in through the provider,
 * which is then the account's way in. The reset flow does NOT give it a
 * password afterwards: `issuePasswordReset` sends a first-password link only to
 * an account with no linked provider (`mayIssueFirstPassword`), because a
 * password beside a provider would bypass a group gate checked only when
 * signing in through that provider.
 *
 * ## A FARM's own provider does not count, and leaves something to retire
 *
 * Only Google, Entra and Apple are callers. A provider a farm runs says what
 * its owner tells it to, so a farm's SAML or OIDC sign-in never writes
 * `emailVerified`. An unproved row such a provider is linked to
 * (`UserIdentityLink`) may have been used by whoever runs it, so the first real
 * proof retires its access and declarations too.
 *
 * Declarations are cleared only when there WAS such a pre-proof way in. A row
 * without one was created by a provider (or by staff), so its declarations
 * were made by the person now signing in, and asking them again would be
 * noise.
 *
 * An account already verified is not touched: linking a provider to a proved
 * account keeps its password, and the timestamp records the first
 * confirmation only.
 *
 * ## It THROWS
 *
 * It used to swallow a failed write, as bookkeeping. It is a security write
 * now, and a caller that continued past a failure would sign the owner in to
 * an account somebody else still holds the password of. Every caller must
 * refuse the sign-in instead; the guard on NULL makes the next attempt retry.
 */
import prisma from '@/lib/prisma';
import { retireAccessBeforeAddressProof } from '@/lib/auth/first-address-proof';
import { edgeLogger } from '@/lib/observability/edge-logger';

export async function markEmailVerifiedByIdp(userId: string): Promise<void> {
    const now = new Date();
    const retired = await prisma.$transaction(async (tx) => {
        const reset = await tx.user.updateMany({
            where: {
                id: userId,
                emailVerified: null,
                OR: [{ passwordHash: { not: null } }, { identityLinks: { some: {} } }],
            },
            data: {
                emailVerified: now,
                passwordHash: null,
                acceptedTermsAt: null,
                acceptedTermsVersion: null,
                ageConfirmedAt: null,
            },
        });
        if (reset.count === 0) {
            await tx.user.updateMany({
                where: { id: userId, emailVerified: null },
                data: { emailVerified: now },
            });
            return false;
        }
        await retireAccessBeforeAddressProof(tx, userId, now);
        return true;
    });

    if (retired) {
        edgeLogger.info('pre-verification credentials retired', {
            component: 'auth',
            userId,
        });
    }
}
