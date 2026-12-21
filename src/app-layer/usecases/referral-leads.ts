/**
 * Referral leads — P10.5 §1b (owner ruling 2026-12-20).
 *
 * A farm-owner invitation does not let anybody in. It leads to a welcome page
 * saying an Agrent employee will contact them to set up their access key, and
 * that page collects how to reach them. This module holds both halves: the
 * anonymous WRITE from that page, and the platform console's READ.
 *
 * ## No tenant is invented
 *
 * The person has no account and no farm. Filing the lead under the inviter's
 * farm would hand a stranger's phone number to that farm; filing it under the
 * platform tenant would make it a platform tenant's record. So the row is
 * tenantless, its contact fields are under the GLOBAL KEK, and the only reader
 * is the platform console — gated twice, `admin.manage` plus
 * `assertPlatformSupport`, at its route.
 *
 * ## Consent is recorded, not assumed
 *
 * The form carries an explicit consent line and the write refuses without it.
 * `consentTextVersion` names the wording they agreed to, the `PersonConsent`
 * convention: a later rewording must not silently re-date an older agreement.
 *
 * ## The row is meant to go away
 *
 * Staff mark a lead contacted and then delete it; the console offers both.
 * A lead is a phone number held only so that somebody can ring it.
 */
import type { RequestContext } from '@/app-layer/types';
import { codedNotFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import prisma from '@/lib/prisma';
import { sanitizePlainText } from '@/lib/security/sanitize';

import { resolveLiveReferral } from './referrals';

/**
 * The wording of the consent line on the welcome page. Bump when
 * `referrals.landing.consent` changes meaning — the stored version is what a
 * lead agreed to.
 */
export const REFERRAL_LEAD_CONSENT_VERSION = 'referral-lead-2026-12-20';

/** How many leads the console lists. */
export const REFERRAL_LEADS_SHOWN = 200;

export interface SubmitReferralLeadInput {
    code?: string | null;
    contactName: string;
    contactPhone: string;
    contactEmail?: string | null;
    consent: true;
}

/**
 * Record a request to be contacted. Anonymous; answers nothing about the code.
 *
 * A code that is not live is DROPPED rather than refused: the person still
 * asked to be called, and refusing would turn the form into a validity oracle
 * for codes. The lead is simply not linked to an invitation.
 */
export async function submitReferralLead(input: SubmitReferralLeadInput): Promise<{ id: string }> {
    // C.5 — sanitised at the usecase, before encryption, because the console
    // renders these and a CSV export would read them too.
    const contactName = sanitizePlainText(input.contactName);
    const contactPhone = sanitizePlainText(input.contactPhone);
    const contactEmail = input.contactEmail ? sanitizePlainText(input.contactEmail) || null : null;
    const referral = input.code ? await resolveLiveReferral(input.code) : null;

    const row = await prisma.referralLead.create({
        data: {
            referralCodeId: referral?.id ?? null,
            contactName,
            contactPhone,
            contactEmail,
            consentAt: new Date(),
            consentTextVersion: REFERRAL_LEAD_CONSENT_VERSION,
        },
        select: { id: true },
    });
    // No contact field in the log line — the row is the only place they live.
    logger.info('referral.lead_received', { component: 'referrals', linked: referral != null });
    return row;
}

export interface ReferralLeadView {
    id: string;
    contactName: string;
    contactPhone: string;
    contactEmail: string | null;
    /** Whether it came through a live invitation. The inviter is not named. */
    referred: boolean;
    createdAt: string;
    contactedAt: string | null;
}

/** The console's list, newest first. Platform staff only — gated at the route. */
export async function listReferralLeads(_ctx: RequestContext): Promise<ReferralLeadView[]> {
    const rows = await prisma.referralLead.findMany({
        orderBy: { createdAt: 'desc' },
        take: REFERRAL_LEADS_SHOWN,
        select: {
            id: true,
            contactName: true,
            contactPhone: true,
            contactEmail: true,
            referralCodeId: true,
            createdAt: true,
            contactedAt: true,
        },
    });
    return rows.map((r) => ({
        id: r.id,
        contactName: r.contactName,
        contactPhone: r.contactPhone,
        contactEmail: r.contactEmail,
        referred: r.referralCodeId != null,
        createdAt: r.createdAt.toISOString(),
        contactedAt: r.contactedAt?.toISOString() ?? null,
    }));
}

/** Somebody has called. Idempotent: a second mark keeps the first date. */
export async function markReferralLeadContacted(ctx: RequestContext, leadId: string): Promise<void> {
    const existing = await prisma.referralLead.findUnique({ where: { id: leadId }, select: { id: true } });
    if (!existing) throw codedNotFound('REFERRAL_LEAD_NOT_FOUND', 'Referral lead not found');
    await prisma.referralLead.updateMany({
        where: { id: leadId, contactedAt: null },
        data: { contactedAt: new Date() },
    });
    logger.info('referral.lead_contacted', { component: 'referrals', actor: ctx.userId });
}

/** Done with it: the phone number goes. */
export async function deleteReferralLead(ctx: RequestContext, leadId: string): Promise<void> {
    const removed = await prisma.referralLead.deleteMany({ where: { id: leadId } });
    if (removed.count === 0) throw codedNotFound('REFERRAL_LEAD_NOT_FOUND', 'Referral lead not found');
    logger.info('referral.lead_deleted', { component: 'referrals', actor: ctx.userId });
}
