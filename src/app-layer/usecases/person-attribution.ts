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
        where: { userId: { in: ids }, published: true },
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
