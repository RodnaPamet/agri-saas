import prisma from '@/lib/prisma';

/**
 * Does `userId` have access that reaches BEYOND `tenantId`?
 *
 * True when the person holds an ACTIVE membership in any other tenant or any
 * org membership — exactly the two things `applyMembershipClaims` puts in a
 * session besides this tenant.
 *
 * Two tenant-controlled mechanisms act on a platform-wide `User` row: an SSO
 * identity provider (which signs the person in) and a SCIM token (which edits
 * their profile). Both are configured by that tenant's own ADMIN, and every
 * self-serve sign-up is the OWNER of a farm, so neither may act on a person
 * whose account is not wholly governed by that tenant (#3196, #3197). This is
 * the one definition of "wholly governed", so the two cannot drift.
 */
export async function reachesBeyondTenant(userId: string, tenantId: string): Promise<boolean> {
    const [elsewhere, orgCount] = await Promise.all([
        prisma.tenantMembership.count({
            where: { userId, status: 'ACTIVE', tenantId: { not: tenantId } },
        }),
        prisma.orgMembership.count({ where: { userId } }),
    ]);
    return elsewhere > 0 || orgCount > 0;
}

/**
 * May an identity provider owned by `tenantId` authenticate `userId`?
 *
 * ## Why this exists (#3196 / #3197)
 *
 * A tenant's IdP is configured by that tenant's own ADMIN, and the e-mail it
 * asserts is whatever that IdP says. Until this check, `linkExternalIdentity`
 * matched the assertion to the PLATFORM-WIDE `User` by e-mail and linked it
 * whenever any membership row existed — and the session `establishSsoSession`
 * mints carries EVERY farm the person belongs to. So any self-serve farm admin
 * who could get a victim a membership row (SCIM did it with no consent) could
 * sign in as that victim and operate their other farms.
 *
 * The rule is therefore about what the session would REACH, not about how the
 * identity was linked. A tenant's IdP may only authenticate a person whose
 * access is wholly inside that tenant:
 *
 *   - an ACTIVE membership in `tenantId` (DEACTIVATED / REMOVED / INVITED rows
 *     used to count, because both lookups had no status filter), and
 *   - no ACTIVE membership in any OTHER tenant and no org membership — the two
 *     things `applyMembershipClaims` would put in the session beyond this one.
 *
 * It runs on EVERY SSO sign-in, not only the first link, and again on every use
 * of the session that sign-in opened (`sso-session-origin`): a JIT-created user
 * who later joins another farm must not stay reachable through the IdP that
 * created them, nor through a session it opened before they joined.
 *
 * ## The cost, stated
 *
 * A person who belongs to this farm AND another (a consultant, an agronomist)
 * can no longer use this farm's SSO; they sign in with their own method. Under
 * `isEnforced`, once anything applies it, such a person would need the
 * break-glass route or must leave one farm. That was preferred
 * to scoping the minted session to one tenant, because a scoped session still
 * hands the IdP's owner the person's PERSON-level data — direct messages, the
 * account export, account deletion — which no tenant's IdP has any claim to.
 */
export async function ssoAuthenticationBlocker(
    userId: string,
    tenantId: string,
): Promise<'no_membership' | 'multi_tenant_account' | null> {
    const here = await prisma.tenantMembership.findUnique({
        where: { tenantId_userId: { tenantId, userId } },
        select: { status: true },
    });
    if (!here || here.status !== 'ACTIVE') return 'no_membership';
    if (await reachesBeyondTenant(userId, tenantId)) return 'multi_tenant_account';
    return null;
}
