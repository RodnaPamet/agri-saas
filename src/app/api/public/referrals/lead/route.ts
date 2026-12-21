/**
 * `POST /api/public/referrals/lead` — P10.5 §1b (owner ruling 2026-12-20).
 *
 * The referral welcome page's "please contact me" form. Anonymous by design:
 * the person has no account yet, which is the whole reason they are asking to
 * be called about an access key. Under `/api/public/` and therefore in
 * `PUBLIC_PATH_PREFIXES` via `/api/public/referrals/`.
 *
 * Refuses without the consent line (`consent: true`), refuses a malformed
 * phone, and otherwise answers `{ ok: true }` — never the row id and never
 * whether the code was live, so the form is not a validity oracle for codes.
 * Staff are told by the batched `referral-lead-alert` job, not from here.
 */
import type { NextRequest } from 'next/server';

import { submitReferralLead } from '@/app-layer/usecases/referral-leads';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { isSameSiteJsonPost } from '@/lib/http/same-site-json';
import { codedBadRequest } from '@/lib/errors/types';
import { ReferralLeadSchema } from '@/lib/schemas';
import { REFERRAL_LEAD_LIMIT } from '@/lib/security/rate-limit';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        // P11.9 — a cross-site `text/plain` form would otherwise file staff a
        // lead with no preflight. Refused with the SAME code as a malformed
        // body, so the answer stays uniform.
        const body = isSameSiteJsonPost(req) ? await req.json().catch(() => null) : null;
        const parsed = ReferralLeadSchema.safeParse(body);
        if (!parsed.success) {
            throw codedBadRequest('REFERRAL_LEAD_INVALID', 'The request could not be accepted.');
        }
        await submitReferralLead({
            code: parsed.data.code ?? null,
            contactName: parsed.data.contactName,
            contactPhone: parsed.data.contactPhone,
            contactEmail: parsed.data.contactEmail || null,
            consent: true,
        });
        return jsonResponse({ ok: true }, { status: 201 });
    },
    { rateLimit: { config: REFERRAL_LEAD_LIMIT, scope: 'referral-lead' } },
);

export const runtime = 'nodejs';
