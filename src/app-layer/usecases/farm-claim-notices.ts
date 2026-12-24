/**
 * What a farm is told about its identity claim (OD76, #3862).
 *
 * Two messages: the submitter of a УРН is asked for a document, because there
 * is no public register to look the number up in; and every OWNER is told what
 * staff decided, whichever kind of number it was. Before this a farm learned of
 * a decision only by opening its profile.
 *
 * Best-effort, after the commit: a mailer that is down undoes no submission and
 * no decision. The email is sent directly rather than through
 * `NotificationOutbox`, which has no Reply-To.
 *
 * Neither message carries a number, and neither says that another farm holds
 * one: a collision and a reviewer's refusal read the same.
 */
import prisma from '@/lib/prisma';
import { publishFreshNotifications } from '@/app-layer/notifications/publish-fresh';
import { resolveRedressAddress } from '@/app-layer/usecases/statement-body';
import { withTenantDb } from '@/lib/db-context';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { sendEmail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import type { FarmIdentityNumberKind } from '@prisma/client';

/** How long an answer waits for these emails; past it they go on by themselves. */
export const CLAIM_MAIL_WAIT_MS = 3_000;

/** A farm has a handful of owners. The bound is on the fan-out. */
const MAX_OWNERS = 25;

/** Asks the person who submitted a УРН for the document staff compare it with. */
export async function tellSubmitterUrnReceived(farm: { tenantId: string; userId: string }): Promise<void> {
    await quietly('received', farm.tenantId, async () => {
        const [user, tenant] = await Promise.all([
            prisma.user.findUnique({ where: { id: farm.userId }, select: { email: true, uiLanguage: true } }),
            prisma.tenant.findUnique({ where: { id: farm.tenantId }, select: { name: true } }),
        ]);
        if (!user?.email || !tenant) return;
        const locale = resolveRecipientLocale(user.uiLanguage);
        const replyTo = resolveRedressAddress();
        const text = await Promise.all([
            translateFor(locale, 'farmClaimNotice.urnReceived.intro', { farm: tenant.name }),
            translateFor(locale, `farmClaimNotice.urnReceived.${replyTo ? 'howToReply' : 'howNoContact'}`),
            translateFor(locale, 'farmClaimNotice.urnReceived.coverEgn'),
        ]);
        await sendEmail({
            to: user.email,
            subject: await translateFor(locale, 'farmClaimNotice.urnReceived.subject', { farm: tenant.name }),
            text: text.join('\n\n'),
            ...(replyTo ? { replyTo } : {}),
            purpose: 'farm-claim',
        });
    });
}

export interface ClaimDecision {
    tenantId: string;
    claimId: string;
    kind: FarmIdentityNumberKind;
    /** WITHDRAWN: a confirmed УРН taken back for another check. */
    outcome: 'VERIFIED' | 'DISPUTED' | 'WITHDRAWN';
    /** When it was decided: a claim can be disputed, reopened and disputed again. */
    at: Date;
}

/** Tells every ACTIVE OWNER, each in their own language: the bell and an email. */
export async function tellOwnersClaimDecided(decision: ClaimDecision): Promise<void> {
    const { tenantId, claimId, kind, outcome, at } = decision;
    await quietly(outcome.toLowerCase(), tenantId, async () => {
        const address = resolveRedressAddress();
        const messages = await withTenantDb(tenantId, async (db) => {
            const owners = await db.tenantMembership.findMany({
                where: { tenantId, status: 'ACTIVE', role: 'OWNER', user: { pseudonymisedAt: null } },
                select: {
                    userId: true,
                    user: { select: { email: true, uiLanguage: true } },
                    tenant: { select: { name: true, slug: true } },
                },
                take: MAX_OWNERS,
            });
            const composed = await Promise.all(owners.map(async (o) => {
                const locale = resolveRecipientLocale(o.user.uiLanguage);
                const say = (key: string) =>
                    translateFor(locale, `farmClaimNotice.${key}`, { farm: o.tenant.name, address: address ?? '' });
                const title = await say(`${outcome}.${kind}.title`);
                const lines = [await say(`${outcome}.${kind}.message`)];
                if (outcome !== 'VERIFIED') lines.push(await say(address ? 'nextStep' : 'nextStepNoContact'));
                return { userId: o.userId, email: o.user.email, slug: o.tenant.slug, title, message: lines.join(' ') };
            }));
            const rows = composed.map((m) => ({
                tenantId,
                userId: m.userId,
                type: 'GENERAL' as const,
                title: m.title,
                message: m.message,
                linkUrl: `/t/${m.slug}/admin/farm-profile`,
                dedupeKey: `${tenantId}:farm-claim:${claimId}:${outcome}:${at.getTime()}:${m.userId}`,
            }));
            await db.notification.createMany({ data: rows, skipDuplicates: true });
            await publishFreshNotifications(db as never, 'farm-claim.bell', rows);
            return composed;
        });
        // After the block, so no transaction is held open over the network, and
        // settled together, so one bad address costs nobody else their mail.
        const sent = await Promise.allSettled(messages.filter((m) => m.email).map((m) => sendEmail({
            to: m.email,
            subject: m.title,
            text: m.message,
            ...(address ? { replyTo: address } : {}),
            purpose: 'farm-claim',
        })));
        const failed = sent.filter((r) => r.status === 'rejected').length;
        if (failed > 0) logFailure(outcome.toLowerCase(), tenantId, `${failed} of ${sent.length} emails were not sent`);
    });
}

/** Never throws, and never keeps the caller past {@link CLAIM_MAIL_WAIT_MS}. */
async function quietly(what: string, tenantId: string, tell: () => Promise<void>): Promise<void> {
    const told = tell().catch((err: unknown) => {
        logFailure(what, tenantId, err instanceof Error ? err.message : String(err));
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
        told,
        new Promise<void>((resolve) => { timer = setTimeout(resolve, CLAIM_MAIL_WAIT_MS); }),
    ]).finally(() => clearTimeout(timer));
}

function logFailure(what: string, tenantId: string, error: string): void {
    logger.warn('farm-claim-notice.failed', { component: 'farm-claim-notices', what, tenantId, error });
}
