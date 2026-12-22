import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { createInsuranceLead, listInquiredParcelIds } from '@/app-layer/usecases/insurance';
import { CreateInsuranceLeadSchema } from '@/app-layer/schemas/insurance.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';
import { jsonWithETag } from '@/lib/http/etag';
import { INSURANCE_LEAD_LIMIT } from '@/lib/security/rate-limit-middleware';

/**
 * Insurance quote leads (#13) — POST an "Ask for offer" request for a parcel.
 * The usecase persists the lead then writes a best-effort confirmation
 * notification. Lead-gen only.
 */
/**
 * Which parcels has this tenant already asked about?
 *
 * The read that did not exist. Without it the Risk page recorded "sent" in
 * component-local `useState`, which dies on unmount — so navigating away and
 * back re-enabled a button whose POST the database refuses with a 409
 * (`@@unique([parcelId, inquirerTenantId])`). The operator retyped a quote
 * request and was told off for it.
 *
 * Returns ids only. `jsonWithETag` per the cold-start convention — this is a
 * small, rarely-changing list a phone re-reads on every visit to the page.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const parcelIds = await listInquiredParcelIds(ctx);
        return jsonWithETag(req, { parcelIds });
    },
);

export const POST = withApiErrorHandling(
    withValidatedBody(
        CreateInsuranceLeadSchema,
        async (req, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }, body) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            const lead = await createInsuranceLead(
                ctx,
                {
                    parcelId: body.parcelId,
                    locationId: body.locationId ?? null,
                    message: body.message,
                    risk: body.risk ?? null,
                    quote: body.quote,
                },
                readIdempotencyKey(req),
            );
            // The SERVER's figures travel back, so the client shows the
            // authoritative number rather than the one it guessed. A replay
            // answers 201 with the ORIGINAL lead in this same shape.
            const quote = lead.quoteJson as {
                premiumCents: number;
                instalmentsCents: number[];
                tariffBp: number;
                engineVersion: number;
            } | null;
            return jsonResponse(
                {
                    id: lead.id,
                    status: lead.status,
                    ...(quote
                        ? {
                              quote: {
                                  premiumCents: quote.premiumCents,
                                  instalmentsCents: quote.instalmentsCents,
                                  tariffBp: quote.tariffBp,
                                  engineVersion: quote.engineVersion,
                              },
                          }
                        : {}),
                },
                { status: 201 },
            );
        },
    ),
    // Its OWN tier, not the exchange inquiry's: a per-minute window allows 600
    // operator emails an hour now that repeat asks are legitimate. Scope is
    // unchanged so existing counters keep their meaning.
    { rateLimit: { config: INSURANCE_LEAD_LIMIT, scope: 'insurance-lead' } },
);
