/**
 * Channels — P9.3a (#2937). The directory, the feed, joining and posting.
 *
 * DOCUMENTED rather than baselined, because the DM surface next door is: all
 * twelve `/api/social/` paths are in the spec, and `error-codes-are-documented`
 * is what asks. A flag-gated surface is still a surface an iOS client builds
 * against, and #1087 is what an undocumented contract costs — five renamed
 * routes, a client 404ing for four days, both suites green throughout.
 *
 * ## Every operation is PERSON-scoped
 *
 * Channel policies key on `app.user_id`, which only `runInUserContext` sets.
 * There is no tenant in any of these paths and that is deliberate: a crop
 * channel spans every farm growing that crop. The farm a caller has open is
 * NAMED (`tenantSlug`) and checked against an ACTIVE membership: on a post it
 * is the farm written beside the name, and on the directory it decides
 * `suggested`.
 *
 * ## A 404 from these paths may mean the FLAG is off
 *
 * Every operation calls `assertFeatureEnabled('social.channels')`, which
 * answers **404** for a disabled flag — deliberately, so an unbuilt surface is
 * not advertised. So a 404 here is "no such channel" OR "channels are off for
 * you", and a client cannot tell them apart. That is the intended ambiguity;
 * it is documented so nobody debugs the wrong one.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import {
    BYTE_RANGE_DESCRIPTION,
    BYTE_RANGE_RESPONSES,
    CHAT_MEDIA_413,
    UPLOAD_LENGTH_REQUIRED_411,
    UPLOAD_SERVER_BUSY_503,
    codedErrorResponses,
    op,
} from './helpers';

const TAGS = ['Channels'];

const ChannelListItemSchema = z
    .object({
        id: z.string(),
        key: z.string().openapi({
            description:
                'The topic key — `crop:wheat`, `input:urea`, `oblast:BG-16`, `topic:help`. The PREFIX is '
                + 'meaningful: a crop channel is suggested to a farm that grows that crop, '
                + 'while an input channel has no such join because every arable farm buys '
                + 'diesel and fertiliser, so it is offered to everybody or to nobody.',
        }),
        nameBg: z.string(),
        nameEn: z.string(),
        kind: z.string().openapi({ description: 'CROP, OBLAST or TOPIC.' }),
        memberCount: z.number().int().openapi({
            description:
                'Denormalised, and necessarily so: the membership policy admits the '
                + 'caller\'s OWN row only, so a member cannot count the others.',
        }),
        slowModeSeconds: z.number().int().openapi({
            description: 'Seconds a member must wait between posts. 0 is off.',
        }),
        joined: z.boolean(),
        banned: z.boolean().openapi({
            description:
                'A moderator banned the caller from this channel (#3785). They still read '
                + 'the posts and the channel stays in their list; posting, replying, '
                + 'leaving and opening attachments are refused. Show it in place of the '
                + 'composer. `joined` is true beside it, even for somebody banned after '
                + 'they had left.',
        }),
        muted: z.boolean().nullable().openapi({
            description: 'Whether the caller has muted it. Null when they have not joined.',
        }),
        unreadCount: z.number().int().nullable().openapi({
            description:
                'Top-level posts since the caller last read the channel. Null, never 0, when '
                + 'they have not joined.',
        }),
        suggested: z.boolean().openapi({
            description:
                'True when this channel fits the farm named by `tenantSlug` — a crop it grows, '
                + 'or the oblast its blocks are in — and the caller has not joined it. Always '
                + 'false without `tenantSlug`, and never true for an `input:` or `topic:` '
                + 'channel. A hint for the screen: nothing joins anybody.',
        }),
    })
    .openapi('ChannelListItem');

const ClosedChannelSchema = z
    .object({
        id: z.string(),
        key: z.string(),
        nameBg: z.string(),
        nameEn: z.string(),
        banned: z.boolean().openapi({
            description: 'As on `ChannelListItem`: a banned member cannot open attachments.',
        }),
    })
    .openapi('ClosedChannel');

const PersonProfileSchema = z
    .object({
        displayName: z.string().nullable().openapi({
            description:
                'Null when there is nothing a channel would show. Reported as absent '
                + 'unless it would actually RENDER — a caller deciding whether to prompt '
                + 'must not be told a name exists while the feed shows the farm alone.',
        }),
        published: z.boolean().openapi({
            description:
                'Whether the profile is published. Reported alongside the name so a '
                + 'client can tell "never set one" from "set one and withdrew it", which '
                + '`displayName` alone collapses.',
        }),
    })
    .openapi('PersonProfile');

const SetDisplayNameSchema = z
    .object({
        displayName: z.string().nullable().openapi({
            description:
                'The new name, or null to clear it. Nullable rather than optional so '
                + '"remove my name" is expressible: an absent key and an explicit null '
                + 'would otherwise be indistinguishable.',
        }),
    })
    .openapi('SetDisplayName');

const HelpfulSchema = z
    .object({
        count: z.number().int().openapi({ description: 'How many people. Never who.' }),
        mine: z.boolean().openapi({ description: 'Whether the caller is one of them.' }),
    })
    .openapi('ChannelPostHelpful');

const ChannelPostSchema = z
    .object({
        id: z.string(),
        authorUserId: z.string(),
        body: z.string().openapi({
            description:
                'EMPTY when `deleted` is true. The row is kept rather than omitted so a '
                + 'reply above it does not dangle; the text is still stored, so a '
                + 'moderation removal remains restorable.',
        }),
        kind: z.string(),
        createdAt: z.string().datetime({ offset: true }),
        deleted: z.boolean().openapi({
            description:
                'True for an author retraction, a moderator removal OR an auto-hide. The '
                + 'three are separate columns and are deliberately COLLAPSED here: telling '
                + 'a reader which one it was would disclose a moderation action to a third '
                + 'party.',
        }),
        card: z.object({
            kind: z.string().openapi({
                description:
                    'NEWS, LISTING, SCHEME or EVENT. The discriminator a client '
                    + 'narrows `payload` on.',
            }),
            payload: z.record(z.string(), z.unknown()).nullable().openapi({
                description:
                    'The card\'s FACTS, locale-independent — a NEWS card carries '
                    + '`{ tag, title, url, source, publishedAt }`. The framing copy is '
                    + 'the reader\'s, from `channels.card.*`, because one channel is '
                    + 'read in both languages and a sentence composed at generation '
                    + 'time would pick a language for every future reader. A LISTING '
                    + 'card\'s facts are resolved from the LIVE listing on every read, '
                    + 'and are NULL (same keys) when `unavailable` is true.',
            }),
            unavailable: z.boolean().optional().openapi({
                description:
                    'True on a LISTING card whose listing is no longer available — '
                    + 'withdrawn, sold, expired, removed by moderation or frozen by a '
                    + 'deletion request. Resolved at read time; the card then carries no '
                    + 'listing facts and `body` is a «no longer available» sentence. '
                    + 'Always false for other kinds. Absent from older servers, where it '
                    + 'reads as false.',
            }),
        }).nullable().openapi({
            description:
                'The machine-written card (P9.4), or null for a post somebody wrote. '
                + 'NULL on a hidden card too, which is the same collapse as the emptied '
                + 'body: a card taken down by moderation must not serve its headline '
                + 'through a different field.',
        }),
        resolvedAt: z.string().datetime({ offset: true }).nullable().openapi({
            description:
                'When a «Въпрос» was marked «Решено», else null — always null on a `POST` '
                + 'or a `CARD`, which cannot carry the state. Added by #2961: the column '
                + 'had been written since P9.3b and returned by nothing, so a resolved '
                + 'question was indistinguishable from an open one through every read '
                + 'path and no client could render it.',
        }),
        author: z
            .object({
                displayName: z.string().nullable(),
                farmName: z.string().nullable(),
                farmHandle: z.string().nullable(),
            })
            .nullable()
            .openapi({
                description:
                    'Who wrote it — «Иван Петров, ЗК Победа» (#2989). NULL on a deleted '
                    + 'post: the body is already empty, and naming somebody above content '
                    + 'nobody can read attributes an accusation to them. Both halves are '
                    + 'independently null and all four states are normal. `displayName` is '
                    + 'null until the person has set one AND published it, which is why '
                    + '`PUT /api/social/profile` exists; the fallback is the FARM ALONE, '
                    + 'never an id or a placeholder. `farmName` is null when the post '
                    + 'recorded no farm — a post predating the column, one whose author '
                    + 'sent no `tenantSlug`, or an author in no farm. Clients render '
                    + 'whichever half exists and show nothing when neither does; '
                    + '`authorUserId` stays beside this so a reply or a report has a '
                    + 'stable key with no name to show. '
                    + '`farmHandle` (#3043) is the handle of the farm the author posted '
                    + 'AS, present only where that farm has a PUBLISHED page — it is what '
                    + 'makes a direct message startable from a post, since the open route '
                    + 'takes a handle. It is NOT an address for the AUTHOR: a DM to a farm '
                    + 'reaches that farm\'s ACTIVE OWNER, who may be somebody else '
                    + 'entirely, so a client offering it should word the control so it '
                    + 'does not promise otherwise. It lives INSIDE this object on purpose, '
                    + 'so a hidden post offers no handle either — a handle beside a '
                    + 'suppressed author would let a client offer to message somebody '
                    + 'about content nobody can read. Decided by the same authority the '
                    + 'exchange uses to attribute a listing, so the two surfaces cannot '
                    + 'disagree about whether a farm is publicly reachable.',
            }),
        helpful: HelpfulSchema.openapi({
            description: '«Полезно» (#3858). Zero and false on a deleted post.',
        }),
        replyCount: z.number().int().openapi({
            description:
                'How many replies hang off this post, so a feed can show that a thread '
                + 'exists without a request per post. Always 0 on a reply, since threads '
                + 'are one level deep. It counts HIDDEN replies too, matching how a '
                + 'hidden post is reported rather than omitted — a count that shrank when '
                + 'a moderator hid one reply would tell every reader that something had '
                + 'been removed.',
        }),
    })
    .openapi('ChannelPost');

export function registerChannelPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/social/profile',
        operationId: 'readOwnPersonProfile',
        summary: 'The caller\'s own display name',
        description:
            'The SIGNAL a client prompts from (#2989): `displayName` is null when there '
            + 'is nothing a channel would show — no row, no name, or a name that is not '
            + 'published — so a composer can ask once before the first post. Those three '
            + 'states answer identically on purpose, because they mean the same thing to '
            + 'a reader of a channel. Gated on `social.channels` rather than a flag of '
            + 'its own, so the entry point cannot be dark while the feature that needs '
            + 'it is live.',
        tags: TAGS,
        success: {
            status: 200,
            description: 'The caller\'s own profile, or the empty state.',
            schema: PersonProfileSchema,
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/social/profile',
        operationId: 'setOwnDisplayName',
        summary: 'Set or clear the caller\'s display name',
        description:
            'Setting a name PUBLISHES it, and that is the design rather than a shortcut: '
            + '`PersonProfile.published` defaults false, so a writer that set the name and '
            + 'left the flag alone would change nothing visible and the person would never '
            + 'learn why. The act of giving a name is therefore the opt-in, and the copy '
            + 'at the call site says so — «Името Ви ще се вижда от други стопанства». '
            + 'Sending `null` or a blank string clears the name AND unpublishes, which is '
            + 'the honest inverse: somebody removing their name is asking not to be named. '
            + 'The name is sanitised and then capped at 60 characters, in that order, so '
            + 'markup cannot pass the cap and be stripped to something shorter afterwards.',
        tags: TAGS,
        // `body` is the Zod schema itself — the helper owns the media type and
        // the description. Passing `{ description, schema }` typechecks only
        // on a WARM tsc; the cold run named it.
        body: SetDisplayNameSchema,
        success: {
            status: 200,
            description: 'The profile as stored.',
            schema: PersonProfileSchema,
        },
        extraResponses: codedErrorResponses({
            400: 'DISPLAY_NAME_TOO_LONG — longer than 60 characters once markup is stripped; or INVALID_BODY.',
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/social/channels',
        operationId: 'listChannels',
        summary: 'The channel directory',
        description:
            'Every open channel, busiest first, with whether the CALLER has joined. '
            + 'Readable by a NON-MEMBER, which is the departure from a conversation: P9.2 '
            + 'cannot suggest a channel nobody can read, and nobody joins one they cannot '
            + 'look into first. The gate is on POSTING, not on reading. `joined` and '
            + '`banned` come from the caller\'s own membership row — the only one the '
            + 'policy admits — so this is one query per caller rather than a lookup per '
            + 'channel.',
        tags: TAGS,
        query: z.object({
            tenantSlug: z.string().optional().openapi({
                description:
                    'The farm the caller has open. Decides `suggested` and nothing else.',
            }),
        }),
        extraResponses: codedErrorResponses({
            403: 'NOT_A_MEMBER_OF_THAT_FARM — `tenantSlug` names a farm the caller has no ACTIVE membership in, or no such farm.',
        }),
        success: {
            status: 200,
            description: 'The directory.',
            schema: z.object({
                channels: z.array(ChannelListItemSchema),
                closed: z.array(ClosedChannelSchema).openapi({
                    description:
                        'Closed channels the caller is a member of. Not part of the directory: '
                        + 'nobody can join or write in one. Listed so a screen that opens one from '
                        + 'a link has its name, and can show a member its photos and voice notes.',
                }),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/social/channels/{channelId}',
        operationId: 'readChannelFeed',
        summary: 'A page of a channel\'s feed',
        description:
            'Top-level posts, newest first, readable by a non-member. `before` is a keyset '
            + 'cursor over `createdAt` and pages backwards. `hasMore` comes from a '
            + 'limit+1 probe, so nothing is filtered after the query — a post-filter would '
            + 'shrink the page and make `hasMore` wrong.',
        tags: TAGS,
        query: z.object({
            limit: z.string().optional().openapi({
                description: 'Positive integer, clamped to 100. Default 50.',
            }),
            before: z.string().optional().openapi({
                description:
                    'ISO timestamp from a previous page\'s oldest post. An unparseable '
                    + 'value is a 400, never ignored: silently returning page one reads to '
                    + 'a paging client as the end of the feed, then as duplicates.',
            }),
            beforeId: z.string().optional().openapi({
                description:
                    'The id of that SAME row, breaking a `createdAt` tie. '
                    + '`createdAt` is `timestamp(3)` and Postgres `now()` is '
                    + 'transaction-stable, so rows written by one `createMany` share a '
                    + 'timestamp — P9.4 writes up to ten cards that way. A cursor on '
                    + '`createdAt` alone drops EVERY row tied with the boundary: '
                    + 'measured, five tied rows paged two at a time returned two. '
                    + 'Optional, because callers already in the wild send `before` '
                    + 'alone and refusing them would turn a silent row loss into an '
                    + 'outage — but send it, or ties are still lost.',
            }),
        }),
        extraResponses: codedErrorResponses({
            400: 'INVALID_LIMIT or INVALID_CURSOR (an unreadable `before`).',
            404: 'CHANNEL_NOT_FOUND — or the `social.channels` flag is off for this caller, which answers 404 by design and is indistinguishable from the first.',
        }),
        success: {
            status: 200,
            description: 'One page of the feed.',
            schema: z.object({
                posts: z.array(ChannelPostSchema),
                hasMore: z.boolean(),
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/social/channels/{channelId}/join',
        operationId: 'joinChannel',
        summary: 'Join a channel',
        description:
            'The person\'s OWN act, and the only way a `ChannelMembership` is ever written '
            + '— P9.2\'s rule is that channels are SUGGESTED and never joined '
            + 'automatically, held by a guard whose allowlist names exactly one file. '
            + 'Idempotent: joining twice answers 200 with `alreadyMember` rather than '
            + 'erroring, and does not double-count. A BANNED member rejoining stays '
            + 'banned — the membership row survives a ban precisely so a rejoin cannot '
            + 'escape it.',
        tags: TAGS,
        extraResponses: codedErrorResponses({
            400: 'CHANNEL_ARCHIVED — the channel is closed and accepts no new members.',
            404: 'CHANNEL_NOT_FOUND, or the flag is off (see the note on this tag).',
        }),
        success: {
            status: 201,
            description: 'Joined. 200 instead of 201 when already a member.',
            schema: z.object({ joined: z.boolean(), alreadyMember: z.boolean() }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/social/channels/{channelId}/join',
        operationId: 'leaveChannel',
        summary: 'Leave a channel',
        description:
            'Idempotent: leaving something you are not in is not an error. Reporting one '
            + 'would tell a caller whether a membership exists, which is not theirs to '
            + 'know.\n\n'
            + 'A BANNED member cannot leave: the ban lives on the membership row, so '
            + 'deleting it would let a leave-and-rejoin escape the ban. That is a 403 '
            + '`CHANNEL_BANNED_CANNOT_LEAVE`, and the channel stays in the caller\'s list '
            + 'with `banned: true`.',
        tags: TAGS,
        extraResponses: codedErrorResponses({
            403: 'CHANNEL_BANNED_CANNOT_LEAVE — the caller is banned from this channel, '
                + 'and the membership row that carries the ban is kept.',
        }),
        success: {
            status: 200,
            description: 'Left, or was never a member.',
            schema: z.object({ left: z.boolean() }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/social/channels/{channelId}/mute',
        operationId: 'muteChannel',
        summary: 'Mute a channel',
        description:
            'Stops the mention and reply PUSH for this caller in this channel. '
            + '`ChannelMembership.mutedAt` has been honoured since #2987 — '
            + '`reachableTargets` filters on it for every mention and reply — and was '
            + 'writable by nobody until #3042, so a mute control would have done nothing '
            + 'while looking exactly like a working one. '
            + 'IDEMPOTENT, and muting an already-muted channel does NOT re-stamp '
            + '`mutedAt`: that moment is when the person chose silence, so the response '
            + 'carries the STORED value rather than the request\'s. '
            + 'It takes effect on the NEXT post and is not retroactive — a push already '
            + 'enqueued is not withdrawn, because re-checking the mute inside the job '
            + 'would let a mute at 23:59 silently cancel a notification somebody was '
            + 'already being told about. '
            + 'The mention ROW is still written for a muted member: a mention records '
            + 'being NAMED, a mute is a statement about being INTERRUPTED, and the Art 15 '
            + 'export reads those rows.',
        tags: TAGS,
        extraResponses: codedErrorResponses({
            404: 'CHANNEL_NOT_JOINED — not a member, so there is no membership row to '
                + 'mute. Shared with the read cursor and deliberately NOT '
                + '`CHANNEL_NOT_A_MEMBER`, whose sentence is about posting. Also 404 when '
                + 'the `social.channels` flag is off for this caller.',
        }),
        success: {
            status: 200,
            description: 'Muted. `mutedAt` is the stored moment, not necessarily now.',
            schema: z.object({ muted: z.boolean(), mutedAt: z.string().nullable() }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/social/channels/{channelId}/mute',
        operationId: 'unmuteChannel',
        summary: 'Unmute a channel',
        description:
            'Clears `mutedAt` to NULL and KEEPS the membership row — deleting the row to '
            + 'unmute would discard `lastReadAt` and `joinedAt` with it, which is P9.5\'s '
            + '"leaving is not lossless" reached by accident rather than by a Leave '
            + 'button. Idempotent: unmuting something that is not muted is not an error.',
        tags: TAGS,
        extraResponses: codedErrorResponses({
            404: 'CHANNEL_NOT_JOINED, or the flag is off (see the note on this tag).',
        }),
        success: {
            status: 200,
            description: 'Unmuted, or was never muted.',
            schema: z.object({ muted: z.boolean(), mutedAt: z.string().nullable() }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/social/channels/{channelId}/read',
        operationId: 'markChannelRead',
        summary: 'Move the read cursor to now',
        description:
            'The caller\'s own act on their own membership row — and the write '
            + '`channel_membership_update` was created for, which until #2990 was an RLS '
            + 'policy whose only stated justification was a write nobody had built. '
            + 'Takes NO body: a client-supplied timestamp would let a phone with a wrong '
            + 'clock park the cursor in the future and silently suppress every later '
            + 'post, which is a badge that never comes back rather than one that is '
            + 'merely wrong. '
            + 'The cursor moves FORWARD ONLY. Sending an older moment is not an error '
            + 'and is not a no-op either: the response reports the STORED cursor rather '
            + 'than echoing what was sent, which is how a stale client learns the real '
            + 'value instead of being told its own number back. '
            + 'POST rather than PUT because it is not idempotent in the sense PUT '
            + 'promises — the value is "now", so calling twice leaves a later cursor '
            + 'than calling once.',
        tags: TAGS,
        extraResponses: codedErrorResponses({
            404: 'CHANNEL_NOT_JOINED — the caller is not a member, so there is nothing to '
                + 'mark. Deliberately NOT `CHANNEL_NOT_A_MEMBER`, which is the POSTING '
                + 'refusal and whose message says "join before posting in it" — the '
                + 'wrong sentence on a read cursor. Also 404 when the '
                + '`social.channels` flag is off for this caller, which is '
                + 'indistinguishable by design.',
        }),
        success: {
            status: 200,
            description:
                'The cursor as STORED, which equals the request moment unless an older '
                + 'one was sent.',
            schema: z.object({ lastReadAt: z.string() }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/social/channels/{channelId}/posts',
        operationId: 'postToChannel',
        summary: 'Post to a channel',
        description:
            'Requires membership. The three access rules — the author is the session, a '
            + 'membership row exists, that row is not banned — are enforced by the '
            + 'DATABASE in `channel_post_insert`\'s WITH CHECK, not only by the usecase, '
            + 'because the usecase is the layer a refactor removes. The usecase reads '
            + 'membership first so the refusal carries a CODE rather than arriving as a '
            + 'Prisma error.\n\n'
            + 'Slow mode is enforced in the usecase and cannot be in SQL: it compares '
            + 'against other rows of the same table, which is the shape a policy on that '
            + 'table cannot query. It is a THROTTLE, so two concurrent posts may both '
            + 'pass — acceptable for a rate limit and not for an access rule, which is '
            + 'why the access rules are in the WITH CHECK and this is not.\n\n'
            + '**`Idempotency-Key` header** (optional, ≤128 chars, #3195). A retry of a '
            + 'send whose answer was lost, under the same key, returns the FIRST post '
            + 'instead of writing a second. The key is scoped to the author. Reusing a '
            + 'key for a different channel or parent answers 409 `IDEMPOTENCY_KEY_REUSED`.',
        tags: TAGS,
        body: z.object({
            body: z.string().min(1).max(8000),
            mentionUserIds: z.array(z.string()).max(5).optional().openapi({
                description:
                    'EXPLICIT user ids, at most five — never parsed from the body, because '
                    + 'there is no person handle in this product: `PersonProfile` has '
                    + '`userId` and `displayName` and no handle, and the DM surface resolves '
                    + 'a FARM handle to that farm\'s owner. A mention must name a MEMBER of '
                    + 'the channel; a non-member (or yourself) is silently DROPPED rather '
                    + 'than refused, so a stale picker does not fail the whole post. '
                    + '`mentionsRecorded` says how many were kept.',
            }),
            kind: z.enum(['POST', 'QUESTION']).optional().openapi({
                description:
                    '«Публикация» or «Въпрос». `CARD` is a THIRD member of the enum and '
                    + 'is deliberately not accepted: a card is machine-written by the '
                    + 'platform queue, so taking one from a caller would let any member '
                    + 'forge a post that renders as the platform\'s own data.',
            }),
            tenantSlug: z.string().optional().openapi({
                description:
                    'The farm to post AS (#2989), recorded at write time so a person who '
                    + 'later leaves that farm does not have their past posts relabelled. '
                    + 'SUPPLIED rather than read from the path, because these routes are '
                    + 'person-scoped and carry no slug — the PAGE is at `/t/{slug}/channels`, '
                    + 'the API is not. An ACTIVE membership is required; an ABSENT value '
                    + 'records no farm and the author line shows the name alone, which is '
                    + 'preferred to guessing from the caller\'s memberships.',
            }),
        }),
        extraResponses: codedErrorResponses({
            400: 'CHANNEL_POST_REQUIRED (empty AFTER sanitising — a body of only markup sanitises to nothing), CHANNEL_POST_TOO_LONG, CHANNEL_ARCHIVED, or CHANNEL_SLOW_MODE with `waitSeconds` in the details.',
            403: 'CHANNEL_NOT_A_MEMBER or CHANNEL_BANNED; or NOT_A_MEMBER_OF_THAT_FARM when `tenantSlug` names a farm the caller is not an ACTIVE member of (#2989). That last one covers "no such farm" as well, deliberately — two codes would make this an enumeration oracle for farm slugs.',
            404: 'CHANNEL_NOT_FOUND, or the flag is off.',
        }),
        success: {
            status: 201,
            description: 'The post.',
            schema: z.object({
                postId: z.string(),
                createdAt: z.string().datetime({ offset: true }),
                mentionsRecorded: z.number().int(),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/social/channels/{channelId}/mentionable',
        operationId: 'findMentionablePeople',
        summary: 'Find a member of the channel to mention',
        description:
            'For the «@» picker (#3858). It finds one person by name and is not a member '
            + 'list: at most 8 people, in name order, with no "there are more".\n\n'
            + 'Only an unbanned member of THIS channel may ask, and the answer holds only '
            + 'unbanned members with a PUBLISHED display name. A member who has set no name, '
            + 'the caller, anybody blocked in either direction, and an account that is '
            + 'suspended or leaving are simply absent; nothing says so.\n\n'
            + 'Send the chosen `userId` in `mentionUserIds` of the post, reply or media '
            + 'upload, and write «@» plus the name in the text. The server never reads names '
            + 'out of the text, and two members may carry the same name.\n\n'
            + 'Limited to 30 requests a minute per person: search after a pause in the typing.',
        tags: TAGS,
        query: z.object({
            q: z.string().openapi({
                description:
                    'Part of the name, case-insensitive. Under 2 characters is '
                    + '`SEARCH_TOO_SHORT`, over 100 `SEARCH_TOO_LONG`.',
            }),
        }),
        extraResponses: codedErrorResponses({
            400: 'SEARCH_TOO_SHORT, SEARCH_TOO_LONG or CHANNEL_ARCHIVED.',
            403: 'CHANNEL_NOT_A_MEMBER or CHANNEL_BANNED.',
            404: 'CHANNEL_NOT_FOUND, or the flag is off.',
        }),
        success: {
            status: 200,
            description: 'The people found. Never cached.',
            schema: z.object({
                people: z.array(z.object({ userId: z.string(), displayName: z.string() })),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/social/channel-search',
        operationId: 'searchChannelPosts',
        summary: 'Search channel posts',
        description:
            'P9.7. Ordered by RECENCY, not relevance — there is deliberately no '
            + 'relevance score in this product. #2868 removed `CONTENT_DEMOTED` '
            + 'because there is no ranking here to demote within, so scoring would '
            + 'introduce the first one and is a product decision rather than an '
            + 'implementation detail. Do not build a UI implying "best match '
            + 'first".\n\n'
            + 'HIDDEN POSTS ARE EXCLUDED IN THE QUERY, not collapsed after it. The '
            + 'three removal columns empty a post\'s body at read time while the '
            + 'column still holds the text, so matching on `body` and then '
            + 'collapsing would return an empty row that tells the searcher a post '
            + 'containing their needle EXISTS — a disclosure channel for exactly '
            + 'the content moderation removed.\n\n'
            + 'MEMBERSHIP IS RELEVANCE, NOT SECURITY. Every channel post is '
            + 'readable by every authenticated caller (`channel_post_select`), '
            + 'there is no visibility column, and P9.1 states there is no private '
            + 'channel in this design — so `scope` narrows for usefulness, not for '
            + 'protection.',
        tags: TAGS,
        query: z.object({
            q: z.string().openapi({
                description:
                    'The needle, case-insensitive. Shorter than 2 characters is a '
                    + '400 `SEARCH_TOO_SHORT` rather than a scan of every post; longer '
                    + 'than 100 (after trimming) is a 400 `SEARCH_TOO_LONG`.',
            }),
            scope: z.enum(['joined', 'all']).optional().openapi({
                description:
                    'Default `joined`. An unrecognised value is a 400 '
                    + '`INVALID_SCOPE`, never a silent fallback — defaulting would '
                    + 'answer a narrower question than was asked and look like an '
                    + 'empty result. The response ECHOES the scope it used, so a '
                    + 'client renders from the answer rather than the request.',
            }),
            limit: z.string().optional().openapi({
                description: 'Positive integer, clamped to 100. Default 50.',
            }),
            before: z.string().optional().openapi({
                description:
                    'ISO `createdAt` of the previous page\'s OLDEST hit. An '
                    + 'unparseable value is a 400 `INVALID_CURSOR`, never ignored.',
            }),
            beforeId: z.string().optional().openapi({
                description:
                    'The id of that same row, breaking a `createdAt` tie. See the '
                    + 'feed read for why ties are routine rather than rare.',
            }),
        }),
        extraResponses: codedErrorResponses({
            400: 'SEARCH_TOO_SHORT, SEARCH_TOO_LONG, INVALID_SCOPE, INVALID_LIMIT or INVALID_CURSOR.',
            404: 'The flag is off.',
        }),
        success: {
            status: 200,
            description: 'One page of hits, newest first.',
            schema: z.object({
                hits: z.array(z.object({
                    post: ChannelPostSchema,
                    channelId: z.string(),
                    channelNameBg: z.string(),
                    channelNameEn: z.string(),
                })),
                hasMore: z.boolean(),
                scope: z.enum(['joined', 'all']).openapi({
                    description: 'The scope actually applied.',
                }),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/social/activity',
        operationId: 'readMyActivity',
        summary: '«За Вас» — replies to your posts and mentions of you',
        description:
            'What happened to the caller across every channel (P9.7). Newest '
            + 'first, paged on `before`.\n\n'
            + 'ONE query rather than a merge: both halves are `ChannelPost` rows — '
            + 'a mention is a post that names you, a reply is a post whose parent '
            + 'is yours — so this is a single OR over one table with the table\'s '
            + 'own ordering. `GET /api/social/inbox` merges because a direct '
            + 'message and an exchange thread live in different tables, and it '
            + 'pays for that with a hand-written total order; there is nothing to '
            + 'merge here.\n\n'
            + '`reason` is a DESCRIPTOR and never a sentence, because the item is '
            + 'produced where the reader\'s language is not yet known. A post that '
            + 'both mentions you AND replies to yours reports `mention`, which is '
            + 'the more specific description — and the same precedence the '
            + 'notification applies, so the two cannot disagree about what an '
            + 'event was.\n\n'
            + 'Your OWN posts never appear: replying to yourself is not something '
            + 'that happened to you.\n\n'
            + 'People you have blocked are left out, as in the channel feed. A post '
            + 'from somebody who has BLOCKED you still appears: it is readable in '
            + 'the feed either way.',
        tags: TAGS,
        query: z.object({
            limit: z.string().optional().openapi({
                description: 'Positive integer, clamped to 100. Default 50.',
            }),
            before: z.string().optional().openapi({
                description:
                    'ISO timestamp from the previous page\'s OLDEST item. An '
                    + 'unparseable value is a 400 (`INVALID_CURSOR`), never ignored: '
                    + 'ignoring returns page one, which a paging client reads as the '
                    + 'end and then as duplicates.',
            }),
            beforeId: z.string().optional().openapi({
                description:
                    'The id of that SAME row, breaking a `createdAt` tie. '
                    + '`createdAt` is `timestamp(3)` and Postgres `now()` is '
                    + 'transaction-stable, so rows written by one `createMany` share a '
                    + 'timestamp — P9.4 writes up to ten cards that way. A cursor on '
                    + '`createdAt` alone drops EVERY row tied with the boundary: '
                    + 'measured, five tied rows paged two at a time returned two. '
                    + 'Optional, because callers already in the wild send `before` '
                    + 'alone and refusing them would turn a silent row loss into an '
                    + 'outage — but send it, or ties are still lost.',
            }),
        }),
        extraResponses: codedErrorResponses({
            400: 'INVALID_LIMIT or INVALID_CURSOR.',
            404: 'The flag is off.',
        }),
        success: {
            status: 200,
            description: 'One page of activity, newest first.',
            schema: z.object({
                items: z.array(z.object({
                    post: ChannelPostSchema,
                    channelId: z.string(),
                    channelNameBg: z.string(),
                    channelNameEn: z.string(),
                    reason: z.enum(['mention', 'reply']).openapi({
                        description:
                            'Why this concerns the caller. A descriptor, not copy — '
                            + 'the reader composes the sentence.',
                    }),
                    parentPostId: z.string().nullable().openapi({
                        description:
                            'Set when the item is a reply, so a client can open the '
                            + 'thread rather than the reply on its own.',
                    }),
                })),
                hasMore: z.boolean(),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/social/channel-posts/{postId}',
        operationId: 'readChannelPost',
        summary: 'One post, by its own id — the permalink read',
        description:
            'Added by #3030 for the permalink page, and it did not already exist: the '
            + 'feed returns TOP-LEVEL posts for a channel and `…/replies` reads the '
            + 'parent only to VALIDATE it, returning the replies alone. Nothing returned '
            + 'a single post, which is exactly what a permalink is.\n\n'
            + 'A REMOVED post answers 200 with the collapse applied — present, empty '
            + 'body, no author — rather than 404. The link may be sitting in somebody\'s '
            + 'push notification from before the removal, and "that never existed" is a '
            + 'different statement from "that is gone". The row\'s existence is not the '
            + 'secret; its content is, and the collapse is what withholds it.\n\n'
            + 'A REPLY is readable by its own id, unlike `…/replies`, which refuses a '
            + 'reply as a parent because threads are one level deep. A push for a reply '
            + 'names the REPLY, so a permalink to one is a legitimate thing to hold, and '
            + '`parentPostId` is returned so a client can offer the parent for context.\n\n'
            + 'Readable by a NON-MEMBER, exactly as the feed and the thread are: '
            + '`channel_post_select` admits any authenticated caller. That is also why a '
            + 'null row is reported as NOT FOUND rather than forbidden — it is a genuinely '
            + 'absent row, never a policy refusal.\n\n'
            + 'No ETag, unlike the library reads: a post\'s reply count and its removal '
            + 'state both change, and a channel is the surface a farmer refreshes rather '
            + 'than one they carry offline.',
        tags: TAGS,
        extraResponses: {
            ...BYTE_RANGE_RESPONSES,
            ...codedErrorResponses({
            404: 'CHANNEL_POST_NOT_FOUND — no such post, or the flag is off.',
            }),
        },
        success: {
            status: 200,
            description:
                'The post, the channel it belongs to, and its parent when it is a reply.',
            schema: z.object({
                post: ChannelPostSchema,
                channelId: z.string(),
                parentPostId: z.string().nullable().openapi({
                    description:
                        'NULL for a top-level post. Set when the permalink names a reply, '
                        + 'which is the only thing a client can link UP by.',
                }),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/social/channel-posts/{postId}/replies',
        operationId: 'readChannelPostReplies',
        summary: 'A page of one post\'s replies',
        description:
            'Added by #2961, which is the defect: `replyToChannelPost` had shipped with '
            + 'NO reader. The feed filters `parentPostId: null` — correctly, since one '
            + 'row cannot be both a reply and a top-level post — and nothing else '
            + 'returned a reply, so a reply went into a row no read path served. The only '
            + 'escape was `alsoToChannel`, which writes a second top-level row.\n\n'
            + 'OLDEST first, and `after` rather than `before`: a thread is a conversation '
            + 'and the answers only make sense in the order they were given, while a feed '
            + 'is read newest-first because the reader wants what is new. The parameter is '
            + 'named differently from the feed\'s on purpose, so a cursor cannot be pasted '
            + 'from one into the other.\n\n'
            + 'Readable by a NON-MEMBER, exactly as the feed is: `channel_post_select` '
            + 'admits any authenticated caller, so a narrower rule here would be a second '
            + 'and disagreeing answer to one question, and a wider one is not available.\n\n'
            + 'A parent the AUTHOR retracted still serves its thread — the replies are '
            + 'other people\'s words. A parent REMOVED by a moderator or AUTO-HIDDEN by '
            + 'the report threshold does not: the answer is an empty page with '
            + '`parentHidden: true` (absent otherwise), never a 404, because the feed '
            + 'still shows that parent as `deleted`. Each reply is collapsed by the same '
            + 'rule as a feed post, so an auto-hidden reply comes back empty rather than '
            + 'serving text the moderation path took down.',
        tags: TAGS,
        query: z.object({
            limit: z.string().optional().openapi({
                description: 'Positive integer, clamped to 100. Default 50.',
            }),
            after: z.string().optional().openapi({
                description:
                    'ISO timestamp from the previous page\'s NEWEST reply. An unparseable '
                    + 'value is a 400, never ignored.',
            }),
        }),
        extraResponses: codedErrorResponses({
            400: 'INVALID_LIMIT, INVALID_CURSOR (an unreadable `after`), or CHANNEL_POST_IS_A_REPLY — asking for a reply\'s own thread, which is a caller error rather than an empty page, because the two are different facts and only one is fixable.',
            404: 'CHANNEL_POST_NOT_FOUND, or the flag is off.',
        }),
        success: {
            status: 200,
            description: 'One page of the thread, oldest first.',
            schema: z.object({
                replies: z.array(ChannelPostSchema),
                hasMore: z.boolean(),
                parentHidden: z.literal(true).optional().openapi({
                    description:
                        'Present (and true) only when the parent was removed by a '
                        + 'moderator or auto-hidden; `replies` is then empty.',
                }),
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/social/channel-posts/{postId}/replies',
        operationId: 'replyToChannelPost',
        summary: 'Reply to a post, optionally also posting it to the channel',
        description:
            'Addressed by the POST id, not `/channels/{channelId}/posts/{postId}` — the '
            + 'channel is derived from the parent row, so a channel id in the path would '
            + 'be redundant and could DISAGREE with it, and then one of the two wins '
            + 'silently.\n\n'
            + '`alsoToChannel` («Също изпрати в канала») writes a SECOND, top-level row '
            + 'rather than setting a flag: the feed filters `parentPostId: null`, so one '
            + 'row cannot be both a reply and a top-level post. Both rows are written in '
            + 'one transaction, and the two are independently moderatable — removing the '
            + 'channel copy does not remove the reply from its thread.\n\n'
            + 'Mentions are recorded on the REPLY only; recording them on the copy too '
            + 'would push twice for one act.\n\n'
            + 'Threads are ONE level deep. Replying to a reply is refused rather than '
            + 'nested, because the feed\'s top-level filter would hide an arbitrarily deep '
            + 'tree and the timeline this renders into flattens to a row list.\n\n'
            + 'A reply IS a post, so slow mode applies — otherwise the way round a '
            + 'throttle is to reply to anything rather than post.',
        tags: TAGS,
        body: z.object({
            body: z.string().min(1).max(8000),
            alsoToChannel: z.boolean().optional(),
            mentionUserIds: z.array(z.string()).max(5).optional(),
            tenantSlug: z.string().optional().openapi({
                description:
                    'The farm to reply AS (#2989) — see `postToChannel`. Recorded at '
                    + 'write time on BOTH rows a reply can produce, the reply and its '
                    + '«Също изпрати в канала» copy, resolved once so the two cannot '
                    + 'disagree about which farm sent them.',
            }),
        }),
        extraResponses: codedErrorResponses({
            400: 'CHANNEL_POST_REQUIRED, CHANNEL_POST_TOO_LONG, CHANNEL_ARCHIVED, CHANNEL_SLOW_MODE, CHANNEL_TOO_MANY_MENTIONS, CHANNEL_THREAD_TOO_DEEP (replying to a reply) or CHANNEL_POST_DELETED (the parent was retracted, removed by a moderator or auto-hidden, so a reply would render beneath «изтрито» with no context).',
            403: 'CHANNEL_NOT_A_MEMBER or CHANNEL_BANNED; or NOT_A_MEMBER_OF_THAT_FARM for a `tenantSlug` the caller is not an ACTIVE member of (#2989).',
            404: 'CHANNEL_POST_NOT_FOUND, or the flag is off.',
        }),
        success: {
            status: 201,
            description: 'The reply, and the channel copy when one was asked for.',
            schema: z.object({
                postId: z.string(),
                channelCopyPostId: z.string().nullable(),
                createdAt: z.string().datetime({ offset: true }),
                mentionsRecorded: z.number().int(),
            }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/social/channel-posts/{postId}',
        operationId: 'deleteChannelPost',
        summary: 'Delete your own post or reply',
        description:
            'THE AUTHOR ONLY. Works for a top-level post and for a reply, by its own id.\n\n'
            + 'The post stays in the feed and in its thread as `deleted: true` with an empty '
            + 'body, no `author` and no `attachment`, so replies keep their parent. The words '
            + 'are overwritten and the photograph or recording is deleted; there is no '
            + 'restore, so a client should ask or offer an undo BEFORE calling.\n\n'
            + 'Idempotent: deleting an already deleted post of yours is `204` again. '
            + 'Allowed for a banned member, in an archived channel and on a post a moderator '
            + 'already hid.\n\n'
            + 'A reply also sent to the channel (`alsoToChannel`) is TWO posts; delete '
            + 'the copy by its own id.\n\n'
            + 'A notice already filed about the post keeps the copy of its text.',
        tags: TAGS,
        extraResponses: codedErrorResponses({
            403: 'CHANNEL_NOT_THE_AUTHOR — the post is somebody else\'s. Also '
                + 'ACCOUNT_DELETION_PENDING while the caller\'s own account deletion is '
                + 'pending, as for every write.',
            404: 'CHANNEL_POST_NOT_FOUND, or the flag is off.',
        }),
        success: { status: 204, description: 'Deleted. No body.' },
    });

    op(registry, {
        method: 'put',
        path: '/api/social/channel-posts/{postId}/helpful',
        operationId: 'markChannelPostHelpful',
        summary: 'Mark a post or an answer as useful',
        description:
            'One «Полезно» per person per post (#3858); sending it again changes nothing. '
            + 'NOBODY is notified, the author included: show it as a number, never as an '
            + 'event. Not on your own post. The slow mode of the channel does not apply.',
        tags: TAGS,
        extraResponses: codedErrorResponses({
            400: 'CHANNEL_POST_DELETED (deleted, removed or hidden), CHANNEL_OWN_POST_HELPFUL or CHANNEL_ARCHIVED.',
            403: 'CHANNEL_NOT_A_MEMBER or CHANNEL_BANNED.',
            404: 'CHANNEL_POST_NOT_FOUND, or the flag is off.',
        }),
        success: { status: 200, description: 'The count as it stands.', schema: HelpfulSchema },
    });

    op(registry, {
        method: 'delete',
        path: '/api/social/channel-posts/{postId}/helpful',
        operationId: 'unmarkChannelPostHelpful',
        summary: 'Take the mark back',
        description:
            'Your own mark only, and always allowed: after leaving the channel, after a ban, '
            + 'and on a post that has since been removed (where the count reads 0).',
        tags: TAGS,
        extraResponses: codedErrorResponses({
            404: 'CHANNEL_POST_NOT_FOUND, or the flag is off.',
        }),
        success: { status: 200, description: 'The count as it stands.', schema: HelpfulSchema },
    });

    op(registry, {
        method: 'put',
        path: '/api/social/channel-posts/{postId}/resolved',
        operationId: 'setChannelQuestionResolved',
        summary: 'Mark a «Въпрос» answered, or un-mark it',
        description:
            'THE ASKER ONLY — the reversible direction, and it matches how the exchange '
            + 'treats a thread\'s owner. A moderator can already remove a post; resolving '
            + 'is not a moderation act.\n\n'
            + 'A PUT with a boolean rather than POST/DELETE, because the state is one '
            + 'nullable column and setting it to what it already is should be a no-op '
            + 'rather than a conflict.\n\n'
            + 'Refusing a non-asker with 403 rather than the 404 a missing post gives: '
            + 'the caller can SEE the post, because the feed is public, so pretending it '
            + 'is absent would contradict what they are looking at.',
        tags: TAGS,
        body: z.object({ resolved: z.boolean() }),
        extraResponses: codedErrorResponses({
            400: 'CHANNEL_NOT_A_QUESTION — only a `QUESTION` carries this state.',
            403: 'CHANNEL_NOT_THE_ASKER.',
            404: 'CHANNEL_POST_NOT_FOUND, or the flag is off.',
        }),
        success: {
            status: 200,
            description: 'The new state. `resolvedAt` is null when un-marked.',
            schema: z.object({
                resolvedAt: z.string().datetime({ offset: true }).nullable(),
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/social/channels/{channelId}/media',
        operationId: 'postChannelMedia',
        summary: 'Post a photograph or a voice note to a channel',
        description:
            'ONE route for both kinds; the FIELD NAME decides — `photo` or `voice`. '
            + 'Exactly one is required, and both at once is a refusal rather than a '
            + 'precedence rule: a post carries one attachment, so silently preferring '
            + 'one would make the other vanish without telling the caller. A caption is '
            + 'optional, because a recording or a photograph alone is a complete post '
            + '(P9.6) — `ChannelPost.body` is nullable and the CHECK accepts a row with '
            + 'an attachment and no text.\n\n'
            + '**The record-less upload class**, which decides the ordering: there is no '
            + '`FileRecord` (its `tenantId` is NOT NULL and a channel has no tenant), so '
            + 'nothing downstream carries a `scanStatus` and there is no download gate '
            + 'to defer to. The AV scan runs at INGEST on the ORIGINAL bytes, before '
            + 'anything is stripped or stored.\n\n'
            + '**«max 2:00» is enforced by the BYTE CEILING, not by the duration.** The '
            + 'server sees bytes, not seconds: `durationMs` is a validated claim stored '
            + 'so a client can size a scrubber without downloading the file, and the '
            + '1.5 MB ceiling is what bounds storage. That bounds duration only '
            + 'approximately — speech at 8 kbps fits far more than two minutes under it, '
            + 'and 320 kbps stereo is refused well short — because enforcing seconds '
            + 'exactly would mean decoding the container server-side, which this does '
            + 'not do. The `audio/wav` file below is the exception: its length is '
            + 'counted from its samples and stored, whatever `durationMs` said.\n\n'
            + '**Photographs are stripped of metadata; VOICE NOTES ARE NOT.** Nothing in '
            + 'this repo strips an audio container, so a recorder that writes a location '
            + 'atom would carry it — #3044 tracks that, and it is stated here rather '
            + 'than left for the image path to imply.\n\n'
            + 'An AV scan of an audio container establishes that the bytes are not a '
            + 'known-malicious payload. Not that the file is a valid recording, and not '
            + 'that it is safe to decode.\n\n'
            + '**Refusal codes.**\n'
            + '- `INVALID_BODY` — not multipart, or not exactly one of `photo` / `voice`.\n'
            + '- `FILE_TOO_LARGE`, `FILE_EMPTY`, `FILE_TYPE_NOT_ALLOWED` — the SHARED '
            + 'upload bounds and vocabulary. 4 MB for a photograph (the avatar ruling), '
            + '1.5 MB for a recording. The type is checked on the MAGIC NUMBER: '
            + 'image/jpeg, image/png, image/webp, audio/mp4, audio/ogg. `audio/webm` is '
            + 'deliberately absent — its EBML magic is shared with video/webm and the '
            + 'two cannot be separated without parsing the track list, so accepting it '
            + 'would let a video through a cap written for speech. The website sends '
            + '`audio/wav` instead, and only this one layout is taken: mono µ-law, 12 000 '
            + 'one-byte samples a second, a 58-byte header (`fmt `, `fact`, `data`) and '
            + 'nothing else, so there is nowhere in it for a place or a device name.\n'
            + '- `VOICE_NOTE_HAS_LOCATION` — the recording carries where it was made '
            + '(`©xyz`, `loci` or an Ogg `LOCATION=` comment). Refused rather than '
            + 'stripped: stripping audio means parsing a container on an upload path, '
            + 'and the recorder this product uses writes no metadata at all (measured). '
            + 'LOCATION only — an encoder tag names a device model and a future recorder '
            + 'may write one legitimately, so refusing it would reject honest recordings '
            + 'for no privacy gain.\n'
            + '- `VOICE_NOTE_DURATION_REQUIRED`, `VOICE_NOTE_TOO_LONG` — a missing or '
            + 'nonsensical length, and one over two minutes. Distinct from '
            + '`FILE_TOO_LARGE` because the remedies differ: record less, versus the '
            + 'file is too big.\n'
            + '- `CHANNEL_NOT_A_MEMBER`, `CHANNEL_BANNED`, `CHANNEL_SLOW_MODE`, '
            + '`CHANNEL_ARCHIVED` — the channel\'s own posting rules, through the same '
            + 'gate `POST /posts` uses.',
        tags: TAGS,
        bodyContentType: 'multipart/form-data',
        body: z.object({
            photo: z.string().optional().openapi({ format: 'binary' }),
            voice: z.string().optional().openapi({ format: 'binary' }),
            durationMs: z
                .string()
                .optional()
                .openapi({ description: 'Required with `voice`. Milliseconds, 1–120000. Counted from the file for `audio/wav`.' }),
            body: z.string().optional().openapi({ description: 'Optional caption.' }),
            kind: z.enum(['POST', 'QUESTION']).optional().openapi({
                description:
                    '«Публикация» or «Въпрос», as on `POST /posts`. Any other value is `INVALID_BODY`.',
            }),
            mentionUserIds: z.array(z.string()).max(5).optional().openapi({
                description:
                    'People the caption names, as on `POST /posts`. One form field per person.',
            }),
            tenantSlug: z.string().optional().openapi({
                description:
                    'The farm to post as, as on `POST /posts`. Omitted, the post shows no farm, '
                    + 'and nothing at all where the author has published no name.',
            }),
        }),
        extraResponses: codedErrorResponses({
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: CHAT_MEDIA_413,
            503: UPLOAD_SERVER_BUSY_503,
            400: 'INVALID_BODY, FILE_TOO_LARGE, FILE_EMPTY, FILE_TYPE_NOT_ALLOWED, IMAGE_UNREADABLE, IMAGE_ANIMATED_NOT_ALLOWED (an animated or multi-page photograph — its metadata is not stripped frame by frame), CHANNEL_TOO_MANY_MENTIONS, VOICE_NOTE_DURATION_REQUIRED, VOICE_NOTE_TOO_LONG, VOICE_NOTE_HAS_LOCATION or CHANNEL_ARCHIVED.',
            403: 'CHANNEL_NOT_A_MEMBER, CHANNEL_BANNED or CHANNEL_SLOW_MODE; or NOT_A_MEMBER_OF_THAT_FARM, as on `POST /posts`.',
            404: 'CHANNEL_NOT_FOUND, or the flag is off.',
        }),
        success: {
            status: 201,
            description: 'The post that now carries the attachment.',
            schema: z.object({
                postId: z.string(),
                createdAt: z.string().datetime({ offset: true }),
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/social/channel-posts/{postId}/attachment',
        operationId: 'readChannelAttachment',
        summary: 'Serve a channel post\'s photograph or voice note',
        description:
            'MEMBERSHIP, which is NARROWER than the post itself. `channel_post_select` '
            + 'is public to any authenticated caller — nobody joins a channel they '
            + 'cannot look into first — so the post\'s text and even its storage key are '
            + 'readable by anybody signed in. The bytes are not, and the reason is the '
            + 'voice note rather than the photograph: a recording carries the speaker\'s '
            + 'VOICE, which is a different class of personal data from their words.\n\n'
            + 'So a NON-MEMBER reading a channel gets a post whose text is there and '
            + 'whose media is 404. A client must not render a broken player or a '
            + 'placeholder for them.\n\n'
            + 'A REMOVED post serves nothing, for all three removal columns — the '
            + 'author\'s retraction, a moderator\'s decision and the auto-hide '
            + 'threshold — and the refusal is the same 404 a missing post gives, so '
            + 'neither answer says which.\n\n'
            + '`Cache-Control: no-store`, so there is no ETag: these bytes must not sit '
            + 'in a shared cache on a phone that may be lost, sold or handed on, and no '
            + 'entry is added to the persistent-SWR allowlist. The content type is the '
            + 'SNIFFED one recorded at upload, served with `X-Content-Type-Options: '
            + 'nosniff`.'
            + '\n\n' + BYTE_RANGE_DESCRIPTION,
        tags: TAGS,
        extraResponses: codedErrorResponses({
                404: 'CHANNEL_POST_NOT_FOUND — no such post, it carries no attachment, it was removed, the caller is not a member, or the flag is off.',
        }),
        success: {
            status: 200,
            description:
                'The bytes, as the type the upload SNIFFED — `image/jpeg`, `image/png`, '
                + '`image/webp`, `audio/mp4`, `audio/ogg` or `audio/wav`. A client reads the '
                + 'content type rather than guessing from the post, because the stored '
                + 'type is per attachment and `nosniff` means a wrong guess is a broken '
                + 'file rather than a corrected one.',
            // `binary`, the DM photo egress's shape — a declared 2xx body rather
            // than a bare content type. `openapi-response-shapes-ratchet` holds
            // shapeless 2xx responses at zero, and it is right to: an operation
            // with no declared body is one a client cannot generate against, and
            // this one serves two media families.
            schema: z.string().openapi({ format: 'binary' }),
        },
    });

}
