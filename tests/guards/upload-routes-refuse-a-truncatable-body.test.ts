/**
 * Every file-accepting route refuses a body the proxy would truncate (#3316).
 *
 * ── The regression this exists for ──────────────────────────────────
 *
 * Whenever the middleware runs — and `src/middleware.ts` matches every `/api`
 * path — Next copies the request body for it and hands the route only the
 * first `experimental.proxyClientMaxBodySize` bytes. Past the limit,
 * `getCloneableBody` logs a warning and ENDS the stream. It does not refuse
 * the request. A route that then calls `req.formData()` gets a parse error on
 * a truncated multipart body, and `withApiErrorHandling` answers its generic
 * 500 — for a file the uploader can do nothing about and the server never saw.
 *
 * Nine routes declared caps ABOVE that limit (100 MB, 50 MB, 32 MB), so every
 * file between the limit and the cap got that 500. #3309 fixed it for the
 * spatial route alone, by adding a `Content-Length` check there; this guard is
 * why the other thirteen cannot be forgotten.
 *
 * ── Two properties, and the second is the one that rots ─────────────
 *
 * 1. Each route calls `assertRequestBodyWithinProxyLimit` BEFORE reading the
 *    form. A check after `formData()` is a check after the throw.
 * 2. No upload cap is declared above what the proxy will pass. A cap above the
 *    limit promises something the server cannot do, and the clamp
 *    (`reachableCap`) is what makes that unrepresentable — so this asserts the
 *    clamp is APPLIED at every declaration, which is the half a future
 *    `const MAX_FOO_BYTES = 80 * 1024 * 1024` would break silently.
 *
 * The population is DERIVED (`tests/helpers/file-accepting-routes.ts`), shared
 * with `upload-route-scan-reachability`, so a fourteenth upload route is in
 * scope the moment it exists rather than when somebody remembers to list it.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { fileAcceptingRoutes, SRC_DIR } from '../helpers/file-accepting-routes';

import { CHANNEL_PHOTO_MAX_BYTES, VOICE_NOTE_MAX_BYTES } from '@/app-layer/usecases/channel-media';
import { DM_PHOTO_MAX_BYTES } from '@/app-layer/usecases/direct-message-photos';
import { PROMOTION_IMAGE_MAX_BYTES } from '@/lib/promotions/promotion-image';
import { AVATAR_UPLOAD_MAX_BYTES } from '@/lib/account/avatar';
import { MAX_UPLOAD_FILE_BYTES, PROXY_CLIENT_MAX_BODY_BYTES } from '@/lib/http/upload-body-limit';
import { FILE_MAX_SIZE_BYTES } from '@/lib/storage';

const ROOT = path.resolve(__dirname, '../..');

/** The call that must precede the form read. */
const GENERAL_GUARD = /\bassertRequestBodyWithinProxyLimit\s*\(/;

/** The form read it must precede. */
const FORM_READ = /\breq\.formData\s*\(\s*\)/;

/**
 * Routes with a body check of their own, and why each is acceptable.
 *
 * Keyed by repo-relative path. An entry means "this route refuses an
 * over-limit body by another name", never "this route is excused" — so each
 * names the call that does it, and the test below verifies that call is
 * actually there rather than taking the reason's word for it.
 */
const OWN_BODY_CHECK: Readonly<Record<string, { call: string; why: string }>> = {
    'src/app/api/t/[tenantSlug]/locations/[id]/spatial-import/route.ts': {
        call: 'assertUploadBodyWithinLimit',
        why:
            'Refuses on `Content-Length` with `SPATIAL_UPLOAD_TOO_LARGE` since #3309, '
            + 'against `SPATIAL_UPLOAD_MAX_BODY_BYTES` — the number the proxy limit is '
            + 'set FROM, so its check is the same bound under the format-specific code '
            + 'its client already switches on.',
    },
};

const read = (f: string) => blankNonCode(fs.readFileSync(f, 'utf-8'));

describe('every file-accepting route refuses an over-limit body (#3316)', () => {
    const routes = fileAcceptingRoutes();

    it('finds the routes at all — the guard is not vacuously passing', () => {
        // A move of `src/app/api`, a rename of `route.ts`, or a switch away
        // from `formData()` would leave every assertion below iterating an
        // empty array and passing for ever. The floor is well under the 14
        // that exist, so ordinary churn does not move it, and a collapse to
        // zero or one does.
        // Collected by tests/reporters/denominator-summary.cjs — the `[tag]`
        // prefix is what that reporter selects on, and jest's default
        // reporter drops console output once a run has >1 suite.
        console.log(`[upload-body-limit-population] ${routes.length} file-accepting route(s)`);
        expect(routes.length).toBeGreaterThanOrEqual(10);
    });

    it.each(routes.map((r) => [path.relative(ROOT, r), r] as const))(
        '%s refuses a body over the proxy limit',
        (rel, file) => {
            const src = read(file);
            const own = OWN_BODY_CHECK[rel];
            if (own) {
                expect(src).toContain(own.call);
                expect(own.why.length).toBeGreaterThan(40);
                return;
            }
            expect(src).toMatch(GENERAL_GUARD);
        },
    );

    it.each(routes.map((r) => [path.relative(ROOT, r), r] as const))(
        '%s checks BEFORE it reads the form',
        (rel, file) => {
            const src = read(file);
            const own = OWN_BODY_CHECK[rel];
            const guard = own ? new RegExp(`\\b${own.call}\\s*\\(`) : GENERAL_GUARD;
            const checkAt = src.search(guard);
            const readAt = src.search(FORM_READ);
            // Both must be present for the comparison to mean anything — a
            // -1 on either side would make `<` accidentally true or false.
            expect(checkAt).toBeGreaterThanOrEqual(0);
            expect(readAt).toBeGreaterThanOrEqual(0);
            expect(checkAt).toBeLessThan(readAt);
        },
    );

    it('every entry in OWN_BODY_CHECK still names a route in the population', () => {
        // A renamed or deleted route would otherwise leave a permanent
        // exemption covering whatever is created at that path next.
        const inPopulation = new Set(routes.map((r) => path.relative(ROOT, r)));
        for (const rel of Object.keys(OWN_BODY_CHECK)) {
            expect(inPopulation.has(rel)).toBe(true);
        }
    });
});

describe('no upload cap promises more than the proxy will pass (#3316)', () => {
    /*
     * These are VALUE assertions, not a source scan, and that is the second
     * version of this test.
     *
     * The first scanned `src/` for `const …_BYTES = n * 1024 * 1024` and
     * reported 19 declarations, of which 16 were nothing to do with a request
     * body: a 2 GB per-tenant storage budget, a 24 MB offline basemap pack,
     * read-back ceilings for a PDF this server DOWNLOADS. A detector whose
     * answer is mostly exclusions is one whose exclusion list becomes the
     * actual rule, and the next reader cannot tell a deliberate omission from
     * a forgotten one.
     *
     * Reading the number instead makes the property exact: whatever
     * arithmetic produced a cap, this is what a route will compare a
     * `file.size` against, and it must not exceed what the transport delivers.
     *
     * It was worth the detour — the broad scan is what established that
     * `MAX_INVOICE_BYTES` (16 MB, above the limit) bounds bytes read back FROM
     * STORAGE rather than an upload, so the issue's table of nine was right.
     */
    const EXPORTED_UPLOAD_CAPS: ReadonlyArray<readonly [string, number]> = [
        ['FILE_MAX_SIZE_BYTES', FILE_MAX_SIZE_BYTES],
        ['AVATAR_UPLOAD_MAX_BYTES', AVATAR_UPLOAD_MAX_BYTES],
        ['DM_PHOTO_MAX_BYTES', DM_PHOTO_MAX_BYTES],
        ['CHANNEL_PHOTO_MAX_BYTES', CHANNEL_PHOTO_MAX_BYTES],
        ['VOICE_NOTE_MAX_BYTES', VOICE_NOTE_MAX_BYTES],
        ['PROMOTION_IMAGE_MAX_BYTES', PROMOTION_IMAGE_MAX_BYTES],
    ];

    it.each(EXPORTED_UPLOAD_CAPS)('%s is reachable through the proxy', (_name, cap) => {
        expect(cap).toBeGreaterThan(0);
        expect(cap).toBeLessThanOrEqual(MAX_UPLOAD_FILE_BYTES);
    });

    it('the ceiling itself is a real number under the body limit', () => {
        // If `MAX_UPLOAD_FILE_BYTES` were Infinity or NaN every assertion
        // above would pass while asserting nothing.
        expect(Number.isFinite(MAX_UPLOAD_FILE_BYTES)).toBe(true);
        expect(MAX_UPLOAD_FILE_BYTES).toBeGreaterThan(0);
        expect(MAX_UPLOAD_FILE_BYTES).toBeLessThan(PROXY_CLIENT_MAX_BODY_BYTES);
        // Collected by tests/reporters/denominator-summary.cjs — the `[tag]`
        // prefix is what that reporter selects on, and jest's default
        // reporter drops console output once a run has >1 suite.
        console.log(
            `[upload-body-limit-caps] body ${PROXY_CLIENT_MAX_BODY_BYTES} B, `
                + `file ${MAX_UPLOAD_FILE_BYTES} B, ${EXPORTED_UPLOAD_CAPS.length} exported cap(s) graded`,
        );
    });

    it('the shared cap was CLAMPED, not merely found to be small', () => {
        // `FILE_MAX_SIZE_BYTES` declares 50 MB and is only inside the limit
        // because `reachableCap` lowered it. Asserting the value alone would
        // stay green if somebody removed the clamp and set the literal to
        // 10 MB — and then the next person to raise the literal reopens the
        // defect with no test to stop them.
        const src = read(path.join(SRC_DIR, 'lib/storage/index.ts'));
        expect(src).toMatch(/FILE_MAX_SIZE_BYTES\s*=\s*reachableCap\(/);
        expect(FILE_MAX_SIZE_BYTES).toBe(MAX_UPLOAD_FILE_BYTES);
    });

    it.each([
        ['src/app/api/t/[tenantSlug]/evidence/imports/route.ts', 'MAX_ARCHIVE_BYTES'],
        ['src/app/api/t/[tenantSlug]/admin/ppp-register/route.ts', 'MAX_UPLOAD_BYTES'],
    ])('%s clamps its own %s', (rel, name) => {
        // Route-local and unexported, so there is no value to read — the
        // clamp is asserted at the declaration instead.
        const src = read(path.join(ROOT, rel));
        expect(src).toMatch(new RegExp(`${name}\\s*=\\s*reachableCap\\(`));
    });
});
