/**
 * The registered name of a company, from our copy of the Търговски регистър's
 * open data (OD21, #3862). Filled by `dist/company-register.mjs import`.
 *
 * The name is a help and nothing more: it fills in what a person would look up,
 * and it verifies no farm. A number that is not in the copy may belong to nobody,
 * to a sole trader who was left out, or to a company with no entry since the
 * register's files begin. Nothing here tells those apart, and nothing may.
 *
 * Never log a name or a number from this file. Prisma's error messages can quote
 * both, so only the error's class is logged.
 */
import prisma from '@/lib/prisma';
import { withTenantDb } from '@/lib/db-context';
import { companyDisplayName, isClosedStatus } from '@/lib/company-register/format';
import { logger } from '@/lib/observability/logger';
import { hashForLookupCandidates } from '@/lib/security/encryption';

export interface RegisteredCompanyView {
    name: string;
    /** The register has closed the company's file. */
    closed: boolean;
    /** The day of its last entry, or of the register file that held it. */
    asOf: Date;
}

const errorClass = (err: unknown): string => (err instanceof Error ? err.name : 'unknown');

/** Null when there is no name to show, for whatever reason. Never throws. */
export async function findRegisteredCompany(eik: string): Promise<RegisteredCompanyView | null> {
    try {
        const row = await prisma.registeredCompany.findUnique({ where: { eik } });
        return row && { name: companyDisplayName(row), closed: isClosedStatus(row.status), asOf: row.asOf };
    } catch (err) {
        // Whoever is typing a number must not be stopped by a help that failed.
        logger.warn('company-register.lookup_failed', { component: 'company-register', reason: errorClass(err) });
        return null;
    }
}

/**
 * Keep, beside a farm's ЕИК claim, what the register calls that company, for the
 * staff console. Called while the number is at hand, because the claim keeps only
 * its hash. It changes nothing on the claim, and a failure costs the reviewer a
 * search by hand.
 */
export async function noteRegisteredCompanyOnClaim(
    { tenantId, eik }: { tenantId: string; eik: string },
): Promise<void> {
    try {
        const company = await findRegisteredCompany(eik);
        const claim = await prisma.farmIdentityClaim.findFirst({
            // By the number too: the farm may have corrected it a moment ago.
            where: { tenantId, kind: 'EIK', eikHash: { in: hashForLookupCandidates(eik, 'eik') } },
            select: { id: true, eikHash: true },
        });
        if (!claim) return;
        // In the farm's own context, because the name is under the farm's key.
        await withTenantDb(tenantId, async (db) => {
            const kept = await db.farmClaimRegisterEntry.findFirst({
                where: { tenantId, claimId: claim.id },
                select: { eikHash: true, name: true, closed: true, asOf: true },
            });
            if (!company) {
                if (kept) await db.farmClaimRegisterEntry.deleteMany({ where: { tenantId, claimId: claim.id } });
                return;
            }
            const data = { eikHash: claim.eikHash, ...company };
            if (
                kept?.eikHash === data.eikHash && kept.name === data.name
                && kept.closed === data.closed && kept.asOf.getTime() === data.asOf.getTime()
            ) return;
            await db.farmClaimRegisterEntry.upsert({
                where: { claimId: claim.id }, update: data, create: { claimId: claim.id, tenantId, ...data },
            });
        });
    } catch (err) {
        logger.warn('company-register.claim_note_failed', {
            component: 'company-register', tenantId, reason: errorClass(err),
        });
    }
}

/** What was kept for these claims, by claim id, without a number since corrected. */
export async function registeredCompaniesOfClaims(claimIds: string[]): Promise<Map<string, RegisteredCompanyView>> {
    if (claimIds.length === 0) return new Map();
    const kept = await prisma.farmClaimRegisterEntry.findMany({
        where: { claimId: { in: claimIds } },
        select: { claimId: true, tenantId: true, eikHash: true, claim: { select: { eikHash: true } } },
        take: claimIds.length,
    });
    const found = new Map<string, RegisteredCompanyView>();
    for (const { claimId, tenantId, eikHash, claim } of kept) {
        if (claim.eikHash !== eikHash) continue;
        // Each name is under its own farm's key, so each is read as that farm:
        // one short read per claim waiting on the page, one at a time.
        const row = await withTenantDb(tenantId, (db) =>
            db.farmClaimRegisterEntry.findFirst({ // guardrail-allow: n+1
                where: { tenantId, claimId },
                select: { name: true, closed: true, asOf: true },
            }));
        if (row) found.set(claimId, row);
    }
    return found;
}
