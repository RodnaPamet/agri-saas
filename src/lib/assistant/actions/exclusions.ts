/**
 * Routes and pages that are NOT something a person asks for, each with why.
 *
 * `tests/guards/assistant-actions-complete.test.ts` requires every write,
 * every download and every page to be in an action or here. This is the place
 * for a machine's own calls and for steps a person never takes on purpose. It
 * is not the place for something the assistant should not do: that is an
 * action like any other, with `way: 'SCREEN'`.
 *
 * Routes are spelled out one by one, also where a whole folder is left out
 * today, because the next route added to that folder may well be a button.
 * A prefix is only for a protocol that no person can ever speak.
 */

export interface ExcludedRoutes {
    readonly why: string;
    /** `METHOD /path`, exactly as an entry's `covers` would name it. */
    readonly routes: readonly string[];
}

export interface ExcludedPrefix {
    readonly why: string;
    /** Ends in a slash, so it cannot swallow a neighbour with a longer name. */
    readonly prefix: string;
}

export interface ExcludedPages {
    readonly why: string;
    readonly pages: readonly string[];
}

export const EXCLUDED_ROUTES: readonly ExcludedRoutes[] = [
    {
        why:
            'Operator endpoints under a platform key. A script or a colleague at a terminal calls '
            + 'them; what staff do on a screen is under /api/t/…/admin and is in the platform area.',
        routes: [
            'DELETE /api/admin/agri-events/[id]',
            'DELETE /api/admin/agro-calendar/overrides/[windowId]',
            'DELETE /api/admin/feature-flags/cohorts',
            'DELETE /api/admin/moderation/channel-bans',
            'DELETE /api/admin/moderation/suspensions',
            'PATCH /api/admin/agri-events/[id]',
            'POST /api/admin/agri-events',
            'POST /api/admin/farm-claims/[claimId]/dispute',
            'POST /api/admin/farm-claims/[claimId]/reopen',
            'POST /api/admin/farm-claims/[claimId]/verify',
            'POST /api/admin/feature-flags/cohorts',
            'POST /api/admin/key-rotation',
            'POST /api/admin/key-rotation/repair-v2',
            'POST /api/admin/launch',
            'POST /api/admin/launch/rollback',
            'POST /api/admin/lookup-rehash',
            'POST /api/admin/moderation/channel-bans',
            'POST /api/admin/moderation/notices',
            'POST /api/admin/moderation/restore',
            'POST /api/admin/moderation/statements',
            'POST /api/admin/moderation/suspensions',
            'POST /api/admin/news-derived-events/[id]/approve',
            'POST /api/admin/news-derived-events/[id]/reject',
            'POST /api/admin/support-schemes/[id]/review',
            'POST /api/admin/tenants',
            'POST /api/admin/tenants/[slug]/transfer-ownership',
            'PUT /api/admin/agro-calendar/overrides',
            'PUT /api/admin/feature-flags',
        ],
    },
    {
        why:
            'Rotates the farm\'s encryption keys. Run by an operator from the runbook; no screen '
            + 'offers it.',
        routes: [
            'POST /api/t/[tenantSlug]/admin/key-rotation',
            'POST /api/t/[tenantSlug]/admin/rotate-dek',
            'POST /api/t/[tenantSlug]/admin/tenant-dek-rotation',
        ],
    },
    {
        why:
            'Another service calls these: payment, mail, virus scan, connected apps and machine '
            + 'telemetry.',
        routes: [
            'POST /api/stripe/webhook',
            'POST /api/webhooks/resend',
            'POST /api/storage/av-webhook',
            'POST /api/integrations/webhooks/[provider]',
            'POST /api/agro/data-streams/[streamId]/ingest',
        ],
    },
    {
        why: 'Fills the staging site with sample accounts, for tests. Answers nowhere else.',
        routes: [
            'POST /api/staging/seed',
        ],
    },
    {
        why:
            'Steps inside signing in. The person signs in once and the app or the browser makes these '
            + 'calls itself.',
        routes: [
            'POST /api/auth/token',
            'POST /api/auth/token/refresh',
            'POST /api/auth/sso/saml/callback',
        ],
    },
    {
        why:
            'The second half of accepting an invitation, after the sign-in it asked for. The browser '
            + 'is sent through it; accepting is guests.invite-accept and organisation.invite-accept.',
        routes: [
            'POST /api/invites/[token]/accept-redirect',
            'POST /api/org/invite/[token]/accept-redirect',
        ],
    },
    {
        why: 'Measurements the app and the browser send about themselves.',
        routes: [
            'POST /api/metrics',
            'POST /api/me/probe-event',
            'POST /api/security/csp-report',
            'POST /api/public/referrals/open',
            'POST /api/t/[tenantSlug]/usage-events',
        ],
    },
    {
        why:
            'The phone keeps its notification address current by itself. Turning notifications on is '
            + 'account.push.',
        routes: [
            'POST /api/account/push-device',
        ],
    },
    {
        why: 'Opening the conversation marks it as read. Nobody asks for that on its own.',
        routes: [
            'POST /api/t/[tenantSlug]/exchange/threads/[threadId]/read',
            'POST /api/social/channels/[channelId]/read',
            'POST /api/social/conversations/[conversationId]/read',
        ],
    },
    {
        why:
            'Scheduled work that runs by itself. The routes start it early, and no screen offers '
            + 'them.',
        routes: [
            'POST /api/t/[tenantSlug]/admin/integrations/google/calendar/sync',
            'POST /api/t/[tenantSlug]/evidence/retention/sweep',
        ],
    },
    {
        why:
            'Older addresses without a farm in them, kept for old clients. The same work is under '
            + '/api/t/…/evidence and is in the documents area.',
        routes: [
            'POST /api/evidence',
            'PUT /api/evidence/[id]',
            'POST /api/evidence/[id]/review',
        ],
    },
    {
        why: 'The conversation with the assistant itself.',
        routes: [
            'POST /api/t/[tenantSlug]/assistant/stream',
            'POST /api/t/[tenantSlug]/assistant/transcribe',
            'POST /api/t/[tenantSlug]/assistant/speak',
            'POST /api/t/[tenantSlug]/assistant/file-kind',
        ],
    },
    {
        why: 'Android\'s share sheet posts here, and the person continues on the page it opens.',
        routes: [
            'POST /share-target',
        ],
    },
    {
        why: 'Pictures a page draws by itself. Nobody downloads them.',
        routes: [
            'GET /api/account/avatar/[userId]',
            'GET /api/promotions/[id]/image',
            'GET /api/public/media/[hash]',
            'GET /api/t/[tenantSlug]/farm-brand/media/[hash]',
            'GET /api/t/[tenantSlug]/farm-logo',
        ],
    },
    {
        why: 'Map tiles and a legend. The map asks for hundreds of them while it moves.',
        routes: [
            'GET /api/public/index-tiles/[token]/[z]/[x]/[y]',
            'GET /api/t/[tenantSlug]/cadastre/wms/[z]/[x]/[y]',
            'GET /api/t/[tenantSlug]/locations/[id]/tiles/[z]/[x]/[y]',
            'GET /api/t/[tenantSlug]/ortho/tiles/[z]/[x]/[y]',
            'GET /api/t/[tenantSlug]/soil/wms/[z]/[x]/[y]',
            'GET /api/t/[tenantSlug]/soil/legend',
        ],
    },
    {
        why: 'Open connections that tell the page something changed.',
        routes: [
            'GET /api/me/stream',
            'GET /api/notifications/stream',
        ],
    },
    {
        why: 'The API\'s own documentation, for developers.',
        routes: [
            'GET /api/docs',
            'GET /api/docs/assets/[asset]',
        ],
    },
];

export const EXCLUDED_ROUTE_PREFIXES: readonly ExcludedPrefix[] = [
    {
        why: 'SCIM: a company directory adds and removes its people here. The protocol has no person in it.',
        prefix: '/api/scim/',
    },
];

export const EXCLUDED_PAGES: readonly ExcludedPages[] = [
    {
        why: 'The address decides where to send the person: their farm, their profile or their farms.',
        pages: ['/', '/dashboard', '/account'],
    },
    {
        why: 'A step on the way somewhere else. The app shows it when it is needed.',
        pages: ['/invite/accepted', '/no-tenant'],
    },
    {
        why:
            'Where a photo, text or link sent from the phone\'s share sheet lands. In the app the same '
            + 'things are done from the photo hint, the diary and a channel.',
        pages: ['/share', '/t/[tenantSlug]/share'],
    },
    {
        why: 'Old addresses that only pass on to the page that replaced them.',
        pages: ['/t/[tenantSlug]/issues', '/t/[tenantSlug]/issues/[issueId]', '/t/[tenantSlug]/issues/dashboard', '/t/[tenantSlug]/issues/new', '/t/[tenantSlug]/onboarding'],
    },
    {
        why:
            'Catches the link in a machine notification and passes on to the machine\'s own page, '
            + 'which is machines.open-one.',
        pages: ['/t/[tenantSlug]/machines/[assetId]'],
    },
];
