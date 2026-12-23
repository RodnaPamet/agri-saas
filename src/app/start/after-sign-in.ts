import { cookies } from 'next/headers';

import { listMyFarms } from '@/app-layer/usecases/my-farms';
import { previewOrgInviteByToken } from '@/app-layer/usecases/org-invites';
import { previewInviteByToken } from '@/app-layer/usecases/tenant-invites';

interface SignedInUser {
    id: string;
    email?: string | null;
    orgMemberships?: { slug: string }[];
}

/** An invitation's own accept step, or its page. */
const INVITATION = /^\/(api\/)?(org\/)?invites?\//;

/**
 * Where somebody who arrived at the wizard by SIGNING IN belongs, or null when
 * the wizard is the right place: they belong to no farm and nobody invited them.
 *
 * Farms are read from the database, so a membership granted during this very
 * sign-in counts.
 */
export async function placeAfterSignIn(user: SignedInUser, next: string | null): Promise<string | null> {
    if (next && INVITATION.test(next)) return next;
    if ((await listMyFarms(user.id)).length > 0) return next ?? '/tenants';
    const org = user.orgMemberships?.[0]?.slug;
    if (org) return next ?? `/org/${org}`;

    // Invited, but signed in with another address: the invitation is still
    // open, and its page says whose it is. A farm of their own is not what this
    // person came for.
    const jar = await cookies();
    const email = user.email ?? null;
    const farmInvite = jar.get('inflect_invite_token')?.value;
    if (farmInvite && (await previewInviteByToken(farmInvite, email))) {
        return `/invite/${encodeURIComponent(farmInvite)}`;
    }
    const orgInvite = jar.get('inflect_org_invite_token')?.value;
    if (orgInvite && (await previewOrgInviteByToken(orgInvite, email))) {
        return `/invite/org/${encodeURIComponent(orgInvite)}`;
    }
    return null;
}
