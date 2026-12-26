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
 * The invitation this visit is about, or null: the one it was on its way to
 * accept, else one this browser opened that is still open. Its page says whose
 * it is, including to somebody signed in with another address.
 */
export async function openInvitation(user: SignedInUser, next: string | null): Promise<string | null> {
    if (next && INVITATION.test(next)) return next;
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
    return openInvitation(user, next);
}
