/**
 * The usage-event vocabulary — #493.
 *
 * Owner, 2026-11-01: *"our server, per account"*. Screen opens and key actions
 * go to `app.agrent.bg`, a superuser page shows them per farm and per screen,
 * and no third-party analytics is involved.
 *
 * ## Why a fixed server-side union and not free text
 *
 * This is the whole privacy design, not a tidiness preference. A `name` the
 * client may compose is a channel through which a record id, a crop, a parcel
 * or something a farmer typed WILL eventually arrive — not maliciously, but
 * because `track('treatment_saved:' + cropName)` is the obvious thing to write
 * when you want a breakdown. A closed union makes that impossible rather than
 * discouraged, and `NAME_SHAPE` below makes the rule checkable instead of
 * remembered.
 *
 * App Privacy declares this as Product Interaction / Analytics, **linked to the
 * user, not used for tracking**. Linked means it is personal data under GDPR,
 * which is why it has a 90-day life rather than living forever beside the
 * audit trail.
 */

/**
 * Where a `screen_opened` happened.
 *
 * The route-shaped values mirror the iOS raw values (`AppSurface`, and
 * `UsageEvents.Screen` for the screens that are not on the bottom bar); the
 * values without a leading slash are screens that are not routes, or whose
 * route carries a record id that must never reach this table. They are `surface`
 * VALUES rather than separate event names so the superuser page groups every
 * screen one way — a screen that is not a route is still a screen.
 */
export const USAGE_SURFACES = [
    '/journal',
    '/grain/calculator',
    '/exchange',
    '/locations',
    '/farm-tasks',
    '/trends',
    '/news',
    '/farm-risk',
    '/dashboard',
    '/notifications',
    '/documents',
    // «Промоции». iOS has emitted it since its `AppSurface` gained the case
    // (#528) and the server dropped every one, because this list never did.
    '/offers',
    // «Склад» (agrent-ios#905): the phone has sent it since 2026-12-24 and it
    // was dropped here (#3927).
    '/inventory',

    // ── social (P8/P9, owner ruling 2026-12-20: measured NOW, for OD9) ──
    //
    // The bottom-bar hub decision (P10.1, #1201) needs to know whether anybody
    // opens these, and until this landed they were invisible to the evidence.
    //
    // A STATIC screen takes its route. A screen whose route carries an id — a
    // channel, a post, a conversation — takes a fixed snake_case name instead,
    // never the route with the id in it, and never the route with the id cut
    // off: `/channels` is the directory, and filing every feed under it would
    // make the directory look busier than it is by exactly the traffic it
    // exists to lead to.
    '/channels',
    '/channels/for-you',
    'channel_feed',
    'channel_thread',
    // «Съобщения»: one inbox for exchange threads AND direct messages (P8.4).
    '/exchange/threads',
    'exchange_conversation',
    'dm_conversation',
    // The farm's public profile: its editor, and somebody else's farm opened
    // in the app. The person's display name has no screen of its own — it is
    // set from the prompt on a channel feed, which `channel_feed` covers.
    '/admin/public-profile',
    'public_farm',

    // ── the hub-navigation trial (P10.1) — RETIRED 2026-12-21 ──
    //
    // The web no longer has these routes (owner ruling: the bottom bar stays),
    // so the web never reports them. They stay ACCEPTED because a phone build
    // that mirrored the trial may still send them, and the rule above is that
    // a shipped client's value is dropped only when nobody can send it. Remove
    // them with the `User.navTrialLayout` column, once no iOS build mirrors
    // the trial.
    '/hubs/home',
    '/hubs/field',
    '/hubs/conversations',
    '/hubs/profile',

    'mechanisator_home',
    'profile',
    'menu',
] as const;

export type UsageSurface = (typeof USAGE_SURFACES)[number];

/**
 * Every event this server will store. Anything else is DROPPED at ingest.
 *
 * Dropped, never refused: a shipped phone build must not break because a name
 * was retired here, and telemetry must never fail the app it measures. The
 * count of dropped names is logged so client drift is visible.
 */
export const USAGE_EVENT_NAMES = [
    // One name for every screen; the screen itself rides in `surface`.
    'screen_opened',

    // ── journal ──
    'treatment_saved',
    'activity_saved',
    'treatment_corrected',
    'treatment_deleted',
    'diary_pdf_downloaded',
    'farm_diary_downloaded',

    // ── costs ──
    'cost_saved',
    'cost_deleted',
    'invoice_scanned',

    // ── tasks ──
    'task_created',
    'task_closed',
    'task_comment_added',

    // ── documents ──
    'document_uploaded',
    'document_scanned',
    'drive_copy_requested',

    // ── exchange ──
    'listing_created',
    'listing_edited',
    // The two custody moves on «Моите обяви» (55.1). Added on the iOS peer's
    // request 2026-11-01, before any row existed — a rename after that needs a
    // migration, which is why the vocabulary is worth settling early.
    'listing_fulfilled',
    'listing_withdrawn',
    'inquiry_sent',
    'message_sent',

    // ── public profile (#2782) ──
    // The publish prompt's funnel: how many farms were ASKED, and how many
    // published. Shown once per prompt render (wizard step, dashboard card);
    // published from any of the three places a farm can publish — the wizard,
    // the dashboard card's way into the editor, or the editor itself.
    'profile_prompt_shown',
    'profile_published',
    // ── share kit (#2772) ──
    // One name per (subject, channel), because the question is WHICH channel
    // farmers actually use to spread a link — Viber or WhatsApp or the phone's
    // own sheet — and `surface` is reserved for `screen_opened`. Never the
    // handle, the listing or the recipient: the name says that a share
    // happened and how, and nothing about what or to whom.
    'profile_share_native',
    'profile_share_viber',
    'profile_share_whatsapp',
    'profile_share_copied',
    'profile_card_downloaded',
    'listing_share_native',
    'listing_share_viber',
    'listing_share_whatsapp',
    'listing_share_copied',
    // ── referrals (P10.5, #1201) ──
    // The «shared» third of the referral funnel, per channel. Opens and
    // registrations are counted server-side on the code itself, because the
    // person opening a referral link has no farm or account to attach an
    // event to. No name carries the code or the recipient.
    'referral_share_native',
    'referral_share_viber',
    'referral_share_whatsapp',
    'referral_share_copied',

    // ── assistant ──
    'assistant_asked',
    'assistant_entry_opened',
    // ── photo hint (P10.8, OD28) ──
    // Requested = a photo was sent; shown = a hint (any verdict) reached the
    // screen. The gap is failures and abandons. Never the photo, the verdict
    // or a cause: the names say a hint happened, nothing about the crop.
    'photo_hint_requested',
    'photo_hint_shown',

    // ── knowledge answers (A5.2) ──
    // The two buttons under an answer. Stored like every name here: a row with
    // the person, the farm and the time, kept 90 days. Never the question, the
    // answer or a source, so a row says only that some answer helped or did not.
    'knowledge_answer_useful',
    'knowledge_answer_not_useful',

    // ── misc ──
    'notification_opened',
    /**
     * The «you are here» parcel pre-tick in «Нов запис» was USED. The position
     * itself is never sent — owner's ruling is that location stays on the
     * phone — so this records that a convenience was taken, not where anybody
     * stood.
     */
    'parcel_located',
] as const;

export type UsageEventName = (typeof USAGE_EVENT_NAMES)[number];

/**
 * The share kit's channel → event name, per subject — #2772.
 *
 * A listing has no `card`: a printed sheet outlives the listing it describes
 * (listings expire and are withdrawn), so the kit offers no A6 card for one.
 */
export const SHARE_EVENT_NAMES = {
    profile: {
        native: 'profile_share_native',
        viber: 'profile_share_viber',
        whatsapp: 'profile_share_whatsapp',
        copy: 'profile_share_copied',
        card: 'profile_card_downloaded',
    },
    listing: {
        native: 'listing_share_native',
        viber: 'listing_share_viber',
        whatsapp: 'listing_share_whatsapp',
        copy: 'listing_share_copied',
    },
    referral: {
        native: 'referral_share_native',
        viber: 'referral_share_viber',
        whatsapp: 'referral_share_whatsapp',
        copy: 'referral_share_copied',
    },
} as const satisfies {
    profile: Record<'native' | 'viber' | 'whatsapp' | 'copy' | 'card', UsageEventName>;
    listing: Record<'native' | 'viber' | 'whatsapp' | 'copy', UsageEventName>;
    referral: Record<'native' | 'viber' | 'whatsapp' | 'copy', UsageEventName>;
};

/**
 * The shape every name must satisfy: lowercase snake_case, nothing else.
 *
 * It is exported so a guard can range over the union and fail on a name that
 * smuggles a value in — `treatment_saved_wheat` passes a human skim and is
 * exactly what this exists to catch. The guard asserts the shape AND that no
 * name contains a crop, a unit or an id-looking segment.
 */
export const NAME_SHAPE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;

/**
 * How long a usage event lives, in days.
 *
 * 90 days, and it is a SHARED constant because two things have to agree about
 * it: the sweep that deletes the rows, and the privacy notice that tells people
 * how long they are kept. Those drift silently, and the drift direction is
 * "the notice promises a shorter life than the data gets".
 *
 * Ninety rather than forever: this is Product Interaction data LINKED to the
 * user, so it is personal data under GDPR, and a retention period is the
 * difference between analytics and a permanent behavioural record. Ninety
 * rather than thirty: a season is the unit this product is used in, and a month
 * of data cannot answer whether a screen is used at sowing but not at harvest.
 */
export const USAGE_EVENT_RETENTION_DAYS = 90;

/** Upper bound on one batch. */
export const MAX_USAGE_EVENTS_PER_BATCH = 50;

/**
 * How far a client clock may be out before `at` is clamped to now.
 *
 * Clamped, not rejected: a phone that has been in a vehicle overnight, or one
 * whose user set the date by hand, still produces real usage — discarding it
 * would bias the data toward people with correct clocks. Nothing aggregates on
 * `at` anyway; `receivedAt` is the server's own and is what counts group by.
 */
export const MAX_CLIENT_CLOCK_SKEW_MS = 48 * 60 * 60 * 1000;

const NAMES = new Set<string>(USAGE_EVENT_NAMES);
const SURFACES = new Set<string>(USAGE_SURFACES);

export function isUsageEventName(v: unknown): v is UsageEventName {
    return typeof v === 'string' && NAMES.has(v);
}

export function isUsageSurface(v: unknown): v is UsageSurface {
    return typeof v === 'string' && SURFACES.has(v);
}
