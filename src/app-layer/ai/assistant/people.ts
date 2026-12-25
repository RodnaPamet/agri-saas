/**
 * Whom the person means by «Иван» (#3891).
 *
 * Resolved on the server and never answered back: the consent the farm agreed
 * to names its diary, tasks, expenses, blocks and stores, and does not name
 * colleagues. So an unmatched word returns only that it did not match one
 * member, without the names it might have been, and the draft carries the
 * member's id beside the word that was said. The form has its own list of
 * members and shows the full name from it, where the person checks it.
 */
import { listAssignableUsers } from '@/app-layer/usecases/tenant-admin';
import type { RequestContext } from '@/app-layer/types';
import { transliterate } from '@/lib/bg-transliterate';

/** The words of a name in one alphabet: «Иван Петров» and «Ivan Petrov» agree. */
function nameWords(name: string): string[] {
    return transliterate(name.toLowerCase())
        .split(/[^\p{L}\p{N}]+/u)
        .filter(Boolean);
}

/** The one member whose name has every word that was said, or null. */
export function matchPerson(
    members: readonly { readonly id: string; readonly name: string | null }[],
    said: string,
): string | null {
    const words = nameWords(said);
    if (words.length === 0) return null;
    const hits = members.filter((m) => {
        const has = new Set(nameWords(m.name ?? ''));
        return words.every((w) => has.has(w));
    });
    return hits.length === 1 ? (hits[0]?.id ?? null) : null;
}

export async function resolvePerson(ctx: RequestContext, said: string): Promise<string | null> {
    return matchPerson(await listAssignableUsers(ctx), said);
}
