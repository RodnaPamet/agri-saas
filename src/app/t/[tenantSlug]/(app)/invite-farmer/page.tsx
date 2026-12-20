import { notFound } from 'next/navigation';

import { getTenantCtx } from '@/app-layer/context';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { InviteFarmerClient } from './InviteFarmerClient';

/**
 * «Покани земеделец» — P10.5 (#1201), OD28.
 *
 * Invites another farmer to register a farm of their OWN. This is NOT staff
 * invitation: bringing a colleague INTO this farm is «Членове» (`TenantInvite`,
 * `src/lib/invites/`), which grants a membership. A referral grants nothing.
 *
 * Under `/t/{slug}/` only so the share counters have a farm to attach to (usage
 * events are per tenant, like the share kit's); the code itself is the
 * PERSON's and is the same under every farm they belong to, which is why its
 * API is `/api/social/referrals` rather than a tenant route.
 *
 * `notFound()` while `social.referrals` is off, matching the API's 404.
 */
export default async function InviteFarmerPage({
    params,
}: {
    params: Promise<{ tenantSlug: string }>;
}) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });
    if (!(await isFeatureEnabled('social.referrals', ctx.userId))) notFound();
    // §1a: the personal mechanisator invitation is offered only to whoever the
    // members route itself would accept it from.
    return (
        <InviteFarmerClient
            tenantSlug={tenantSlug}
            canInviteMechanisator={ctx.appPermissions.admin.members === true}
        />
    );
}
