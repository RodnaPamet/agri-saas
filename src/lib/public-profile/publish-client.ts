import { CONSENT_TEXT_VERSION } from './consent';
import { checkHandleShape, suggestHandles } from './handle';

/**
 * Publish a farm's public page in one action — the client half of #2782's
 * «Публикувайте стопанството си» step.
 *
 * It calls the SAME four `farm-brand` operations the editor does, in the
 * editor's order, rather than a new server path:
 *
 *   1. `PUT /farm-brand`             the public name (creates the draft)
 *   2. `PUT /farm-brand/handle`      the address, retrying the server's own
 *                                     suggestions when it is taken
 *   3. `PUT /farm-brand/consent`     the consent, for THIS text version
 *   4. `PUT /farm-brand/publication` `{ published: true }`
 *
 * A second publish path would be a way to publish without a consent record,
 * which is the one thing `projectFarmBrand`'s preconditions exist to refuse.
 * Consent is recorded by its own call because it is a legal artefact; the
 * wizard step shows the editor's consent text and records its version.
 *
 * Stops at the first refusal and says which step refused. A consent recorded
 * before a refused publication STANDS, which is the editor's documented safe
 * direction: a true record of agreement with nothing published.
 */

export type PublishOutcome =
    | { readonly ok: true; readonly handle: string }
    | {
          readonly ok: false;
          readonly step: 'content' | 'handle' | 'consent' | 'publication';
          readonly code: string | null;
      };

/**
 * The address to try first, from the farm's name — the same normalisation the
 * server applies (`checkHandleShape` on the transliterated slug), so what the
 * step SHOWS is what the server will store. Null when the name yields no usable
 * address at all; the caller then sends the person to the editor to choose one.
 */
export function proposedHandle(farmName: string): string | null {
    const verdict = checkHandleShape(farmName);
    if (verdict.ok) return verdict.handle;
    return suggestHandles(farmName, { displayName: farmName })[0] ?? null;
}

async function put(
    apiUrl: (path: string) => string,
    path: string,
    body: unknown,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; code: string | null; suggestions: string[] }> {
    try {
        const res = await fetch(apiUrl(path), {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (res.ok) return { ok: true, data };
        // The envelope is NESTED — `{ error: { code, details } }`. A flat read
        // compiles, returns undefined, and loses the suggestions (the editor's
        // rendered test caught exactly that).
        const err = (data.error ?? {}) as { code?: string; details?: { suggestions?: string[] } };
        return { ok: false, code: err.code ?? null, suggestions: err.details?.suggestions ?? [] };
    } catch {
        return { ok: false, code: null, suggestions: [] };
    }
}

/** How many server suggestions to try after the first address is taken. */
const MAX_HANDLE_ATTEMPTS = 3;

export async function publishFarmProfile(
    apiUrl: (path: string) => string,
    input: { readonly displayName: string; readonly handle: string },
): Promise<PublishOutcome> {
    const content = await put(apiUrl, '/farm-brand', { displayName: input.displayName });
    if (!content.ok) return { ok: false, step: 'content', code: content.code };

    let handle = input.handle;
    let claimed = await put(apiUrl, '/farm-brand/handle', { handle });
    const tried = new Set([handle]);
    while (!claimed.ok && claimed.code === 'FARM_HANDLE_TAKEN' && tried.size <= MAX_HANDLE_ATTEMPTS) {
        // The server's suggestions, derived from this farm — never a counter.
        const next = claimed.suggestions.find((s) => !tried.has(s));
        if (!next) break;
        tried.add(next);
        handle = next;
        claimed = await put(apiUrl, '/farm-brand/handle', { handle });
    }
    if (!claimed.ok) return { ok: false, step: 'handle', code: claimed.code };
    // The STORED handle: the server normalises, and echoing the input would
    // show an address that does not exist.
    handle = typeof claimed.data.handle === 'string' ? claimed.data.handle : handle;

    const consent = await put(apiUrl, '/farm-brand/consent', { textVersion: CONSENT_TEXT_VERSION });
    if (!consent.ok) return { ok: false, step: 'consent', code: consent.code };

    const published = await put(apiUrl, '/farm-brand/publication', { published: true });
    if (!published.ok) return { ok: false, step: 'publication', code: published.code };

    return { ok: true, handle };
}
