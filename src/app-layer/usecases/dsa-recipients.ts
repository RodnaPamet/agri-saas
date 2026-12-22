/**
 * DSA Art 24(3) — the average monthly active recipients, as recorded (#3703).
 *
 * Reads what `dsa-recipient-count` wrote; never recomputes from `UsageEvent`,
 * whose 90-day retention is the reason the figures are recorded at all. The
 * caller is the platform console (`/admin/usage`), gated there exactly as the
 * rest of that page is.
 *
 * `average` is NULL until six months exist. A figure averaged over fewer months
 * would be presented to a regulator as the six-month average it is not, so the
 * console shows the months it has and says how many are missing instead.
 */
import { prisma } from '@/lib/prisma';
import { DSA_AVERAGE_MONTHS } from '@/app-layer/jobs/dsa-recipient-count';

export interface DsaRecipientSummary {
    /** Newest first, at most six. */
    months: { month: string; activeRecipients: number }[];
    /** Mean of `months`, rounded; NULL until six months are recorded. */
    average: number | null;
    monthsRequired: number;
}

export async function getDsaRecipientSummary(db = prisma): Promise<DsaRecipientSummary> {
    const rows = await db.dsaMonthlyRecipients.findMany({
        orderBy: { month: 'desc' },
        take: DSA_AVERAGE_MONTHS,
        select: { month: true, activeRecipients: true },
    });
    const average =
        rows.length === DSA_AVERAGE_MONTHS
            ? Math.round(rows.reduce((sum, r) => sum + r.activeRecipients, 0) / rows.length)
            : null;
    return { months: rows, average, monthsRequired: DSA_AVERAGE_MONTHS };
}
