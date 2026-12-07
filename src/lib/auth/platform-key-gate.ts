/**
 * The platform-key gate, returning the ACTOR to attribute with (#3358).
 *
 * Every keyed route needs the same two things — a refusal response when the
 * key is wrong, and a value to record for who decided — and five of them had
 * written the first by hand and then thrown the second away. Two carried a
 * verbatim copy of a `platformGate` helper that returned `NextResponse | null`
 * and discarded `verifyPlatformApiKey`'s return entirely, which is how both
 * came to read a reviewer's name out of the request body instead.
 *
 * So the gate hands back the actor rather than a boolean: there is nothing
 * left for a route to forget to build, and no reason for one to reach for a
 * header. A route wanting the key GENERATION for something else reads
 * `actor.generation` off the same value.
 *
 * `ok: false` carries the response to return as-is, so the refusal shape is
 * identical across all of them — including the 503 for an unconfigured
 * deployment, which is not an auth failure and must not be answered as one.
 *
 * ## Why this is its OWN module and not part of `platform-admin.ts`
 *
 * It was, for about ten minutes, and `worker-bundle-imports-resolve` caught
 * it: `platform-admin.ts` is reachable from `scripts/worker.ts`, and it had
 * imported `NextRequest` as a TYPE only — erased at compile time, so
 * `next/server` never reached the worker bundle. Returning a `NextResponse`
 * needs the VALUE, which made `next/server` a real runtime dependency of the
 * worker. Keeping the response-shaped half in a route-only module leaves that
 * bundle exactly as it was.
 *
 * @module lib/auth/platform-key-gate
 */
import { NextResponse, type NextRequest } from 'next/server';

import {
    PlatformAdminError,
    verifyPlatformApiKey,
    type PlatformKeyGeneration,
} from '@/lib/auth/platform-admin';

export type PlatformKeyGate =
    | {
          readonly ok: true;
          readonly actor: { readonly kind: 'platform-key'; readonly generation: PlatformKeyGeneration };
      }
    | { readonly ok: false; readonly response: NextResponse };

export function platformKeyGate(req: NextRequest): PlatformKeyGate {
    try {
        const { generation } = verifyPlatformApiKey(req);
        return { ok: true, actor: { kind: 'platform-key', generation } };
    } catch (err) {
        if (err instanceof PlatformAdminError) {
            return { ok: false, response: NextResponse.json({ error: err.message }, { status: err.status }) };
        }
        throw err;
    }
}
