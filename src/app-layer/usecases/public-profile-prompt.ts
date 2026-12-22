/**
 * «Публикувайте стопанството си» — the publish prompt, #2782.
 *
 * Owner ruling 2026-12-20: prompt every new farm ONCE to publish its public
 * profile — a skippable step at the end of the `/start` wizard, and a
 * dismissible card on the dashboard for a farm without a published profile.
 * Members-only stays the DEFAULT (OD3): the prompt asks, it never publishes,
 * and declining is one tap that is never asked again.
 *
 * Measured 2026-11-07 (#2844): zero `FarmBrand` rows in production, because
 * the only way to a public page was an address nobody had seen. This is the
 * way in.
 *
 * ## "Once" is one column, written by BOTH declines
 *
 * `TenantOnboarding.publicProfilePromptDismissedAt`. Skipping the wizard step
 * writes it, so a farm that just said "not now" does not land on a dashboard
 * asking the same question — that would be twice. Per FARM and server-side,
 * not localStorage: the decision belongs to the farm, and an owner opening the
 * dashboard on a second device must not be asked again.
 *
 * ## The publish itself is NOT here
 *
 * Publishing goes through the existing `farm-brand` usecases — content, handle,
 * consent, publication — in the order the editor uses, because consent is a
 * legal artefact recorded by its own call against a specific text version, and
 * a second publish path that skipped any of those would be a way to publish
 * without the farm having agreed to anything.
 */
import { runInTenantContext } from '@/lib/db-context';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { assertCanAdmin } from '../policies/common';
import type { RequestContext } from '../types';

/**
 * Whether this caller should SEE the prompt.
 *
 * `false` rather than a refusal for a non-admin: the dashboard asks this for
 * every member, and a READER is in a normal state, not an error. Publishing is
 * an owner act (every `farm-brand` write is `assertCanAdmin`), so a prompt to a
 * member who cannot act on it would be a button that 403s.
 *
 * The flag key is a LITERAL so an operator can find the gate by reading this
 * file — `social.public-profile`, the same flag every publish route checks. A
 * prompt toward a dark-launched surface would advertise it.
 */
export async function shouldPromptPublicProfile(ctx: RequestContext): Promise<boolean> {
    if (!ctx.permissions.canAdmin) return false;
    if (!(await isFeatureEnabled('social.public-profile', ctx.userId))) return false;

    const [onboarding, brand] = await runInTenantContext(ctx, (db) =>
        Promise.all([
            db.tenantOnboarding.findUnique({
                where: { tenantId: ctx.tenantId },
                select: { publicProfilePromptDismissedAt: true },
            }),
            db.farmBrand.findFirst({
                where: { tenantId: ctx.tenantId },
                select: { published: true, removedByModerationAt: true },
            }),
        ]),
    );
    if (onboarding?.publicProfilePromptDismissedAt) return false;
    if (brand?.published) return false;
    // A page a moderator took down cannot be published, so prompting the
    // owner to publish it would offer a button that refuses.
    if (brand?.removedByModerationAt) return false;
    return true;
}

/**
 * Record that this farm declined the prompt. Idempotent: a second decline
 * keeps the FIRST timestamp, which is when the farm actually answered.
 *
 * An upsert, because a farm created by `/start` may have no onboarding row
 * yet — and "has no row" must not be a reason the decline is lost.
 */
export async function dismissPublicProfilePrompt(
    ctx: RequestContext,
): Promise<{ dismissedAt: Date }> {
    assertCanAdmin(ctx);
    return runInTenantContext(ctx, async (db) => {
        const existing = await db.tenantOnboarding.findUnique({
            where: { tenantId: ctx.tenantId },
            select: { publicProfilePromptDismissedAt: true },
        });
        if (existing?.publicProfilePromptDismissedAt) {
            return { dismissedAt: existing.publicProfilePromptDismissedAt };
        }
        const now = new Date();
        await db.tenantOnboarding.upsert({
            where: { tenantId: ctx.tenantId },
            create: { tenantId: ctx.tenantId, publicProfilePromptDismissedAt: now },
            update: { publicProfilePromptDismissedAt: now },
        });
        return { dismissedAt: now };
    });
}
