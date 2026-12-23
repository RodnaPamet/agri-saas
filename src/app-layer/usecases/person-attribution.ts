/**
 * WHO WROTE THIS — the one spelling, shared by channels (#2989) and direct
 * messages (owner ruling 2026-12-22).
 *
 * A post or a message shows «Иван Петров, ЗК Победа»: the person's PUBLISHED
 * display name and the farm they wrote AS, or the farm alone, or neither.
 * Three rules, and each lives here once, because two spellings of an
 * attribution rule is how one surface comes to print a name the other
 * withholds (#1664's class):
 *
 *   1. THE NAME comes from `PersonProfile.displayName` where `published` is
 *      true — never `User.name`, which is encrypted BECAUSE it is personal
 *      data and is published nowhere. `PersonProfile` has RLS DISABLED, so the
 *      `published: true` clause in {@link resolvePublishedNames} is the ONLY
 *      thing withholding an unpublished name. A blank published name is the
 *      same as none.
 *   2. THE FARM is a tenant id RECORDED AT WRITE TIME by the writer, resolved
 *      to `Tenant.name` here. Recorded rather than derived, because the only
 *      read-time rule available ("oldest membership, then id") would relabel
 *      every past message of a person who leaves a farm.
 *   3. THE RECORDED FARM is only ever one the writer holds an ACTIVE
 *      membership of — {@link resolveActingFarmId}. A client names it by slug;
 *      the server never takes it unchecked.
 */
import prisma from '@/lib/prisma';
import { codedForbidden } from '@/lib/errors/types';

type NameReader = Pick<typeof prisma, 'personProfile'>;
type BrandReader = Pick<typeof prisma, 'farmBrand' | 'publicFarmProfile'>;
type FarmReader = Pick<typeof prisma, 'tenant'>;

/**
 * userId → published display name, for those who have one. ONE query for the
 * whole set: callers pass a page's worth of authors, never one at a time.
 */
export async function resolvePublishedNames(
    db: NameReader,
    userIds: readonly string[],
): Promise<Map<string, string>> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return new Map();
    const profiles = await db.personProfile.findMany({
        // `deletionRequestedAt: null`: a person who asked to be deleted was
        // told they stop being visible to others STRAIGHT AWAY (#1655), so
        // their published name goes for the whole 30-day grace — on channels
        // and in DMs together, because both read it here. Cancelling the
        // request clears the column and the name comes back with it.
        where: { userId: { in: ids }, published: true, user: { deletionRequestedAt: null } },
        select: { userId: true, displayName: true },
    });
    const names = new Map<string, string>();
    for (const p of profiles) {
        // A published row with a null or blank name is the same as no name:
        // rendering an empty string would print «, ЗК Победа» with a comma
        // and nothing before it.
        const name = p.displayName?.trim();
        if (name) names.set(p.userId, name);
    }
    return names;
}

/**
 * tenantId → the farm's PUBLISHED public name, for farms whose page is live.
 *
 * The curated `FarmBrand.displayName` as projected to `PublicFarmProfile` —
 * deliberately NOT `Tenant.name`, which is the registered name and for a sole
 * trader is often the person's own (OD2). A page counts only while BOTH say
 * so: the brand is `published` AND its projection exists, so a page taken
 * down or withdrawn after a conversation opened stops naming the farm at once.
 * Two queries for the whole set.
 *
 * Takes its client as an argument: the caller decides how the read crosses
 * RLS (`FarmBrand` is tenant-scoped) and names its own bypass reason.
 */
export async function resolvePublishedFarmNames(
    db: BrandReader,
    tenantIds: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
    const ids = [...new Set(tenantIds.filter((id): id is string => id != null))];
    if (ids.length === 0) return new Map();
    const brands = await db.farmBrand.findMany({
        // A page a moderator took down names nobody, even while the
        // owner's own `published` switch still reads true.
        where: {
            tenantId: { in: ids },
            published: true,
            removedByModerationAt: null,
            handle: { not: null },
        },
        select: { tenantId: true, handle: true },
    });
    const handles = brands.flatMap((b) => (b.handle ? [b.handle] : []));
    if (handles.length === 0) return new Map();
    const projected = await db.publicFarmProfile.findMany({
        where: { handle: { in: handles } },
        select: { handle: true, displayName: true },
    });
    const nameByHandle = new Map(projected.map((p) => [p.handle, p.displayName.trim()]));
    const out = new Map<string, string>();
    for (const b of brands) {
        const name = b.handle ? nameByHandle.get(b.handle) : undefined;
        if (name) out.set(b.tenantId, name);
    }
    return out;
}

/**
 * Which name a farm is shown by, beside a person — the ONE rule, with its
 * condition as an explicit parameter so each surface states it:
 *
 *   1. the farm's PUBLISHED public name, whenever it has one;
 *   2. otherwise its REGISTERED name (`Tenant.name`), but only when
 *      `writerSpokeAsFarm` — the person has themselves written as that farm
 *      where this is shown. That is what a channel post always is (its author
 *      wrote it), so channels pass `true`. In a DM it is false for a recipient
 *      reached through a handle who has not answered: naming their farm by its
 *      registered name there would hand a stranger a name the farm withholds
 *      from its public page;
 *   3. otherwise null — the client's neutral label.
 */
export function farmLabel(
    published: string | null | undefined,
    registered: string | null | undefined,
    writerSpokeAsFarm: boolean,
): string | null {
    if (published) return published;
    if (writerSpokeAsFarm && registered) return registered;
    return null;
}

/** tenantId → farm name. ONE query for the whole set. */
export async function resolveFarmNames(
    db: FarmReader,
    tenantIds: readonly (string | null | undefined)[],
): Promise<Map<string, string>> {
    const ids = [...new Set(tenantIds.filter((id): id is string => id != null))];
    if (ids.length === 0) return new Map();
    const tenants = await db.tenant.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true },
    });
    return new Map(tenants.map((t) => [t.id, t.name]));
}

/**
 * The farm a writer speaks AS, from a client-supplied slug — or null when no
 * slug was sent.
 *
 * NOT FORGEABLE: the writer must hold an ACTIVE membership of a live farm
 * with that slug, or the write is refused. One code covers "no such farm" and
 * "not your farm" deliberately — two would make this an enumeration oracle for
 * farm slugs. A MISSING slug is null rather than a guess: recording "oldest
 * membership" here would be the read-time rule merely frozen into a row.
 *
 * On the GLOBAL client and outside any transaction: `TenantMembership` is
 * RLS-keyed on `app.tenant_id`, which `runInUserContext` does not set, so this
 * read inside a person-scoped transaction would match nothing and every write
 * would silently record null.
 */
export async function resolveActingFarmId(
    userId: string,
    tenantSlug: string | undefined | null,
): Promise<string | null> {
    if (!tenantSlug) return null;
    const membership = await prisma.tenantMembership.findFirst({
        where: {
            userId,
            status: 'ACTIVE',
            tenant: { slug: tenantSlug, deletedAt: null },
        },
        select: { tenantId: true },
    });
    if (!membership) {
        throw codedForbidden(
            'NOT_A_MEMBER_OF_THAT_FARM',
            'You are not a member of that farm.',
        );
    }
    return membership.tenantId;
}
