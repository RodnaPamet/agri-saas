/**
 * Guardrail test: Admin API route authorization coverage.
 *
 * Scans the TENANT admin API route files to ensure they import a centralised
 * authorization guard rather than raw `getTenantCtx`.
 *
 * Accepted guard:
 *   - `requirePermission` — the sole admin-authorization guard
 *     (Epic C.1 — granular PermissionKey). The legacy role-tier
 *     helpers (`requireAdminCtx` / `requireWriteCtx` / `requireRoleCtx`)
 *     were removed once every route had migrated; the ratchet at
 *     `no-legacy-admin-guard.test.ts` keeps them from returning.
 *
 * Adding a new admin route? Wrap the handler with
 * `requirePermission('admin.X', …)` from
 * `@/lib/security/permission-middleware` and add the URL to
 * `ROUTE_PERMISSIONS` in `@/lib/security/route-permissions`. The
 * companion guardrail `tests/guardrails/api-permission-coverage.test.ts`
 * verifies the route ↔ map sync.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';

// ─── Configuration ───

/**
 * Routes that MUST use the centralized `requirePermission` guard.
 *
 * ## Scope: the tenant tree only, and that is correct
 *
 * This docblock said "all admin-only API route files". It is not: `BASE_DIR`
 * is `src/app/api/t/[tenantSlug]`, so the 22 route files under
 * `src/app/api/admin` are never seen here.
 *
 * That exclusion is right rather than an oversight — those are PLATFORM admin
 * routes and use a different mechanism, so `requirePermission` would never
 * appear in them. Measured: of the 22, **21** are guarded by
 * `verifyPlatformApiKey` and 1 (`diagnostics`) by `ctx.permissions.canAdmin`;
 * none is unguarded.
 *
 * What is missing is a coverage guard for THAT tree — a new platform admin
 * route added without either mechanism would pass CI silently, exactly as a
 * tenant one would have before this file existed. Tracked separately rather
 * than widened into here, because the predicate is different.
 *
 * Format: relative path from src/app/api/t/[tenantSlug]/
 * Every route file listed here is checked for the centralized admin guard import.
 */
const ADMIN_ONLY_ROUTES = [
    // Platform-support console (#12) — global catalogues. These carry
    // requirePermission('admin.manage') like every other admin route, PLUS an
    // assertPlatformSupport(ctx) call that restricts them to the designated
    // PLATFORM_TENANT_SLUG. The extra gate is what stops one tenant's admin
    // curating a feed that every other tenant reads.
    'admin/promotions/route.ts',
    'admin/promotions/[id]/route.ts',
    // Artwork upload/removal. Same two gates as its siblings, and the one most
    // worth having them: the bytes it accepts render in EVERY tenant's feed.
    'admin/promotions/[id]/image/route.ts',
    'admin/promotions/[id]/leads/route.ts',
    // The supplier leaflet a promotion was read from (#2750). It earns both
    // gates for the same reason the image route does — the row it hangs off is
    // global, so `admin.manage` alone would let any tenant's OWNER read another
    // supplier's source document — and it carries a THIRD: it serves bytes, so
    // `downloadPromotionSource` owns the AV egress gate and is registered in
    // `USECASE_SEAMS` in `download-route-gate-reachability`.
    'admin/promotions/[id]/source/route.ts',
    // «Прочети брошура» (#2664) — upload a supplier leaflet and PROPOSE its
    // offers. Same two gates, and it earns them twice over: it stores bytes
    // AND spends platform AI budget, so one farm's admin reaching it would
    // charge every other farm's ceiling for a document only this console
    // curates. It writes no `Promotion` at all, which is a separate control
    // and not a substitute for these.
    'admin/promotions/leaflet-scan/route.ts',
    // «Функции» (#2706) — the session-authenticated door onto the platform flag
    // table. Same two gates as its neighbours, and the widest blast radius in
    // this list by a distance: the others curate data a farm reads, while a
    // switch here turns a FEATURE on or off for every farm at once.
    'admin/feature-flags/route.ts',
    // «Ключове за достъп» (#3463) — who may open a new account. Same two
    // gates: `admin.manage`, and the platform tenant in the handler.
    'admin/access-keys/route.ts',
    'admin/access-keys/[id]/revoke/route.ts',
    // «Потвърждаване на стопанства» (#2963) — the session-authenticated door
    // onto the farm-identity review queue. Same two gates as its neighbours,
    // and `admin.manage` alone is further from sufficient here than anywhere
    // else in this list: `FarmIdentityClaim` carries no `tenantId`, so without
    // `assertPlatformSupport` an ADMIN of any farm could verify ANOTHER farm's
    // identity — not curate data a farm reads, but assert who it is.
    'admin/farm-claims/route.ts',
    'admin/farm-claims/[claimId]/verify/route.ts',
    'admin/farm-claims/[claimId]/dispute/route.ts',
    'admin/farm-claims/[claimId]/reopen/route.ts',
    // #3095 — the agro calendar's override console, session door. Same
    // two-gate shape as farm-claims: the table is tenantless, so the handler
    // adds assertPlatformSupport on top of admin.manage.
    'admin/agro-calendar/overrides/route.ts',
    'admin/agro-calendar/overrides/[windowId]/route.ts',
    // #3078 — the global events catalogue's owner console, session door.
    // `AgriEvent` is tenantless, so `admin.manage` alone would let an ADMIN
    // of any farm put an event in every farm's calendar and every crop
    // channel; `assertPlatformSupport` in the handler is the isolation.
    'admin/agri-events/route.ts',
    'admin/agri-events/[eventId]/route.ts',
    // P10.5 §1b — referral leads: strangers' phone numbers, tenantless, so
    // `admin.manage` is the floor and `assertPlatformSupport` the isolation.
    'admin/referral-leads/route.ts',
    'admin/referral-leads/[leadId]/route.ts',
    // #2735 — the moderation console's session door. Listed here for the same
    // reason as the farm-claims trio above: the models are TENANTLESS, so
    // `admin.manage` alone would let an ADMIN of any one farm triage every
    // other farm's Art 16 notices, and `assertPlatformSupport` in the handler
    // is what supplies the isolation this list does not.
    'admin/moderation/notices/route.ts',
    'admin/moderation/restore/route.ts',
    'admin/moderation/channel-bans/route.ts',
    'admin/moderation/suspensions/route.ts',
    'admin/moderation/statements/route.ts',
    'admin/moderation/metrics/route.ts',
    // #2996 — "which decisions produced no statement of reasons". Same
    // reasoning as its five neighbours above, and it is the view where the
    // tenantless-models argument bites hardest: the rows it returns span every
    // farm's moderation history, so `admin.manage` alone would hand one farm's
    // ADMIN a list of every other farm's unexplained decisions.
    'admin/moderation/unexplained-decisions/route.ts',
    // #3758 — open ONE notice's saved copy. Same tenantless argument, and the
    // strongest of the set: the copy is often a private message.
    'admin/moderation/notices/[noticeId]/snapshot/route.ts',
    // …and its photo or voice note, on the same terms.
    'admin/moderation/notices/[noticeId]/snapshot/media/route.ts',
    // #3858 — a channel's slow mode, closing and reopening. Tenantless again:
    // one farm's ADMIN could otherwise close a channel for the whole country.
    'admin/moderation/channels/route.ts',
    'admin/moderation/channels/[channelId]/route.ts',
    'admin/companies/route.ts',
    'admin/companies/[id]/route.ts',
    // Platform-tenant gated: a price typed here renders in every tenant's
    // Trends chart, so it is curation of a global catalogue rather than
    // tenant work — same shape as companies/promotions above.
    'admin/market-prices/route.ts',
    // The superuser price OVERRIDE (#1587). Same two gates as its sibling
    // above, and the one that most needs them: a price typed here does not
    // merely fill a gap the feeds leave, it SUPPRESSES the feed for every
    // tenant's calculator and net worth. `admin.manage` alone would hand that
    // to the owner of any farm, since every tenant owner holds it.
    'admin/market-prices/overrides/route.ts',
    'admin/market-prices/overrides/[commodity]/route.ts',
    // The БАБХ ПРЗ register upload (#2077). Same two gates, and the stakes
    // are the highest of the cluster: a dose loaded here is suggested to every
    // tenant and may be transcribed onto a regulated document, so
    // `admin.manage` alone — held by the OWNER of every farm — would be the
    // wrong boundary by a wide margin.
    'admin/ppp-register/route.ts',
    // /admin/* routes
    'admin/members/route.ts',
    'admin/members/[membershipId]/route.ts',
    'admin/members/[membershipId]/deactivate/route.ts',
    // Reactivate a deactivated/removed member (inverse of deactivate)
    'admin/members/[membershipId]/reactivate/route.ts',
    // Bulk-deactivate (remove) members — selection action-row
    'admin/members/bulk/delete/route.ts',
    // Fully remove selected members (→ REMOVED) — selection action-row
    'admin/members/bulk/remove/route.ts',
    // БАБХ farm-record — plant-protection certificates per member
    'admin/members/[membershipId]/certificates/route.ts',
    'admin/settings/route.ts',
    // WP-2 — per-tenant module gating ("simple mode")
    'admin/modules/route.ts',
    // The farm's dictation switch (#3902)
    'admin/voice/route.ts',
    // БАБХ farm-record — one-per-tenant farm identity block
    'admin/farm-profile/route.ts',
    'admin/farm-profile/eik/route.ts',
    'admin/farm-profile/urn/route.ts',
    'admin/scim/route.ts',
    'admin/integrations/route.ts',
    'admin/integrations/diagnostics/route.ts',
    // SP-1 — SharePoint connection management (delegated-consent OAuth)
    'admin/integrations/sharepoint/route.ts',
    'admin/integrations/sharepoint/connect/route.ts',
    'admin/integrations/sharepoint/sites/route.ts',
    'admin/integrations/sharepoint/test/route.ts',
    // #2005 — Google Drive + Calendar connection management (consent OAuth)
    'admin/integrations/google/route.ts',
    'admin/integrations/google/connect/route.ts',
    // #2020 — bring the farm's Google Calendar into line with its deadlines
    'admin/integrations/google/calendar/sync/route.ts',
    'admin/roles/route.ts',
    'admin/roles/[roleId]/route.ts',
    // Bulk-delete custom roles (selection action-row)
    'admin/roles/bulk/delete/route.ts',
    'admin/api-keys/route.ts',
    'admin/api-keys/[keyId]/route.ts',
    // Bulk-revoke API keys (selection action-row)
    'admin/api-keys/bulk/delete/route.ts',
    'admin/key-rotation/route.ts',
    'admin/tenant-dek-rotation/route.ts',
    'admin/rotate-dek/route.ts',
    // Ag observability — stock-ledger reconciliation (integrity sweep)
    'admin/ledger-reconciliation/route.ts',
    'admin/sessions/route.ts',
    // Epic 1, PR 3 — token-redemption invite flow (admin invite management)
    'admin/invites/route.ts',
    'admin/invites/[inviteId]/route.ts',
    // Bulk-revoke pending invites (selection action-row)
    'admin/invites/bulk/delete/route.ts',

    // Epic 44 — risk matrix configuration

    // Billing routes (admin-only)
    'billing/checkout/route.ts',
    'billing/portal/route.ts',
    'billing/events/route.ts',

    // SSO configuration (admin-only)
    'sso/route.ts',

    // Security management (admin-only mutation/operations)
    'security/sessions/revoke-user/route.ts',
    'security/sessions/revoke-all/route.ts',
    'security/mfa/policy/route.ts',
];

/**
 * The import pattern that indicates proper admin authorization.
 *
 * `requirePermission` (Epic C.1) is the sole canonical guard — the
 * legacy `require*Ctx` role helpers were removed once every route had
 * migrated, so this is now a single-element list.
 */
const ADMIN_GUARD_PATTERNS = [
    'requirePermission',
];

const BASE_DIR = path.resolve(
    __dirname,
    '../../src/app/api/t/[tenantSlug]'
);

// ─── Tests ───

describe('Admin API route authorization coverage', () => {
    // Verify each admin route imports the centralized guard
    for (const routePath of ADMIN_ONLY_ROUTES) {
        const displayPath = `api/t/[tenantSlug]/${routePath}`;

        test(`${displayPath} uses centralized admin guard`, () => {
            const fullPath = path.join(BASE_DIR, routePath);

            // Route file must exist
            expect(fs.existsSync(fullPath)).toBe(true);

            // #1774 — blanked. `hasGuard` is asserted TRUE, so a route
            // whose docblock merely NAMES `requirePermission` would have
            // satisfied its own authorization check. Measured before
            // converting: 48 of 48 listed routes call it in real code, so
            // this closes a hole rather than reporting one.
            const content = blankNonCode(fs.readFileSync(fullPath, 'utf-8'));

            // Must import at least one admin guard utility
            const hasGuard = ADMIN_GUARD_PATTERNS.some(pattern =>
                content.includes(pattern)
            );

            expect(hasGuard).toBe(true);

            // Must NOT use raw getTenantCtx (which skips role check)
            // Exception: if the file also imports a guard, it may use getTenantCtx
            // for non-admin handlers (e.g. GET that's read-only). We check that
            // the guard import exists — that's the critical assertion.
        });
    }

    // Scan for new admin/* route files not in the allowlist
    test('no admin/* route file exists without being listed in ADMIN_ONLY_ROUTES', () => {
        const adminDir = path.join(BASE_DIR, 'admin');

        /*
         * TWO WAYS THIS PASSED OVER NOTHING — #2377 §1.
         *
         * It read `if (!fs.existsSync(adminDir)) return;`. A rename or a move
         * of the admin route tree made this test RETURN EARLY and report
         * success, which is the shape that issue is about: the absence of the
         * thing being checked reading as the thing being fine. The directory
         * missing is not "nothing to check", it is "this guard no longer knows
         * where to look", and the only honest answer is to fail.
         *
         * The second path is the assertion below. `missing` derives from
         * `routeFiles`, so a walk that found nothing leaves `missing` empty and
         * `expect(missing).toEqual([])` passes — reporting that no admin route
         * is unlisted having discovered no admin routes at all.
         *
         * Both are closed here: the directory must exist, and the walk must
         * find a plausible number of routes. Measured at the time: 43 route.ts
         * files under this tree against 50 allowlist entries, so the floor sits
         * well below it and an ordinary route being added or removed does not
         * move it.
         */
        expect({ adminDir, exists: fs.existsSync(adminDir) }).toEqual({ adminDir, exists: true });

        const routeFiles: string[] = [];
        function walk(dir: string, prefix: string) {
            const entries = fs.readdirSync(dir, { withFileTypes: true });
            for (const entry of entries) {
                const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    walk(path.join(dir, entry.name), rel);
                } else if (entry.name === 'route.ts') {
                    routeFiles.push(`admin/${rel}`);
                }
            }
        }
        walk(adminDir, '');

        // The denominator, before anything is derived from it.
        expect(routeFiles.length).toBeGreaterThan(30);

        const missing = routeFiles.filter(
            f => !ADMIN_ONLY_ROUTES.includes(f)
        );

        expect(missing).toEqual([]);
    });

    // Verify no admin route uses raw getTenantCtx without a guard
    test('no admin route uses raw getTenantCtx without an admin guard import', () => {
        const violations: string[] = [];

        for (const routePath of ADMIN_ONLY_ROUTES) {
            const fullPath = path.join(BASE_DIR, routePath);
            if (!fs.existsSync(fullPath)) continue;

            // #1774 — blanked, as above.
            const content = blankNonCode(fs.readFileSync(fullPath, 'utf-8'));
            const hasGuard = ADMIN_GUARD_PATTERNS.some(p => content.includes(p));
            const usesRawCtx = content.includes('getTenantCtx');

            if (usesRawCtx && !hasGuard) {
                violations.push(routePath);
            }
        }

        expect(violations).toEqual([]);
    });
});
