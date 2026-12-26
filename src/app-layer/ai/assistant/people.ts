/**
 * Whom the person means by «Иван» (#3891).
 *
 * Resolved on the server and never answered back: the consent the farm agreed
 * to names its diary, tasks, expenses, blocks and stores, and does not name
 * colleagues. So an unmatched word returns only whether nobody or more than one
 * member has it, without the names it might have been, and the draft carries the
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

/** The one member, or why there is not one. */
export type FoundPerson = { readonly id: string } | { readonly id: null; readonly why: 'nobody' | 'several' };

/** The one member whose name has every word that was said. */
export function matchPerson(
    members: readonly { readonly id: string; readonly name: string | null }[],
    said: string,
): FoundPerson {
    const words = nameWords(said);
    if (words.length === 0) return { id: null, why: 'nobody' };
    const hits = members.filter((m) => {
        const has = new Set(nameWords(m.name ?? ''));
        return words.every((w) => has.has(w));
    });
    const [one, another] = hits;
    if (one === undefined) return { id: null, why: 'nobody' };
    return another === undefined ? { id: one.id } : { id: null, why: 'several' };
}

/** What the model is told: why, and never who. */
export const PERSON_NOTE = {
    nobody: 'Nobody on the farm has that name. Ask for the full name.',
    several: 'More than one person on the farm has that name. Ask which of them, by family name.',
} as const;

export async function resolvePerson(ctx: RequestContext, said: string): Promise<FoundPerson> {
    return matchPerson(await listAssignableUsers(ctx), said);
}
