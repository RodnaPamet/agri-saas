'use client';

/**
 * One message in a conversation — P8.3 (#2797).
 *
 * ## Grouping is a PROP, not something this component works out
 *
 * `grouped` means "the message above this one is from the same sender, close
 * in time" — so this bubble drops the sender line and tightens its top
 * margin. The decision needs the PREVIOUS message, which a single bubble does
 * not have, so the timeline makes it. A component that tried would need the
 * whole list and would re-render all of it on any change.
 *
 * ## A deleted message keeps its place
 *
 * `body` arrives null for a deleted message and the row still renders, with a
 * stated absence. Removing it would renumber the conversation under the other
 * party — and P5.3 needs a deleted message to say so, because «Сигнализирай»
 * is not offered on one and its report snapshot would otherwise be an empty
 * body indistinguishable from a capture failure.
 *
 * ## Edited is shown, not hidden
 *
 * A message silently rewritten after the other person read it is worse than
 * one marked as edited. Same reasoning as the server keeping `editedAt` at
 * all.
 *
 * ## The reaction gesture lives HERE, and it is not the only way in
 *
 * A long press targets ONE message, so it belongs on the bubble rather than on
 * the timeline — putting it on the scroll container would mean hit-testing to
 * find out which bubble was held. `useLongPress` attaches on a coarse pointer
 * only, for `<SwipeRow>`'s reason, and calls `onRequestReactions`.
 *
 * `<SwipeRow>`'s rule comes with it: **a gesture is an enhancement over a
 * control, never the control**. A long-press-only reaction is a reaction a
 * keyboard or screen-reader user cannot make, so the same callback also sits
 * on a real focusable `<button>` that is in the DOM whether or not anybody has
 * pressed anything — revealed on hover and on focus rather than conditionally
 * rendered, because a control that only appears after a gesture cannot be
 * tabbed to before it.
 *
 * Nothing here calls `preventDefault()`. #449 put it on a tooltip trigger's
 * `onPointerDown` and made every wrapped link inert on touch.
 *
 * **Swipe-to-reply is still NOT here, and the reason has changed** (#2829).
 * It used to be that `DirectMessage` carried no `replyToMessageId`, so a reply
 * had nothing to point at; #2880 added the column, its FK and the
 * same-conversation trigger, and the API half now accepts
 * `replyToMessageId` on send and returns a `replyTo` preview on read.
 *
 * What remains is this component's own: the gesture, the FOCUSABLE reply
 * control beside it (the `<IconAction>` rule above — a gesture is invisible to
 * a keyboard and a screen reader), the quoted preview inside the bubble, and a
 * rendered test under a coarse `matchMedia`, since the branch is dead under
 * jsdom's always-false stub. Do not read the API half landing as the gesture
 * being available.
 *
 * **IT IS HERE NOW** — the gesture, the focusable control and the quoted
 * preview all landed together, and that grouping is the point rather than
 * convenience: a swipe with no keyboard path is an action some people cannot
 * perform, and a reply with no visible quote is a message whose context only
 * the sender can see.
 *
 * What is still NOT here is the composer's side of it — holding the quoted
 * message while the operator types, and passing `replyToMessageId` on send.
 * That belongs to the page (P8.4), like the reaction picker and the report
 * dialog, and this component only decides WHEN a reply is asked for.
 *
 * ## Two gestures on one element, and the spread that loses one
 *
 * `useLongPress` (reactions) and `useSwipeAction` (reply) both return
 * `onPointerDown` / `onPointerMove` / `onPointerUp` / `onPointerCancel`.
 * `{...a.handlers} {...b.handlers}` keeps only the second set — a plain object
 * spread, no composition, no warning — so one gesture silently stops working.
 * `composeHandlers` merges them, and the rendered test asserts BOTH still fire
 * from this one node.
 *
 * They do not otherwise compete: a horizontal drag passes `useLongPress`'s
 * 10px move tolerance and cancels the hold, so hold means reactions and drag
 * means reply without either hook knowing about the other.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { composeHandlers, useLongPress, useSwipeAction } from '@/components/ui/hooks';
import Image from 'next/image';
import Link from 'next/link';

import { Button } from '@/components/ui/button';
import { IconAction } from '@/components/ui/icon-action';
// nucleo, not the legacy icon package — see the note in
// `message-composer.tsx`. `MessageSmile` rather than `FaceSmile`: the
// control reacts to THIS message.
import { ArrowTurnLeft, Flag, MessageSmile, Pen2, ThumbsUp, Trash, UserXmark } from '@/components/ui/icons/nucleo';
import { StatusBadge } from '@/components/ui/status-badge';
import { cn } from '@/lib/cn';
import { useDateFormat } from '@/lib/i18n/use-date-format';

import { chatDayKey } from './day-pill';

export interface MessageBubbleProps {
    readonly body: string | null;
    /**
     * An optional action rendered under the body — a channel card's «Отвори»
     * (#3063). A real `<a>`, so it is keyboard reachable and the browser's own
     * open-in-new-tab works; never a `<div onClick>`.
     *
     * NOT rendered on a deleted message, for the same reason P5.3 does not
     * offer «Сигнализирай» on one: there is nothing left to open, and a link
     * to the source of content that has been taken down is the one place it
     * would still be reachable.
     */
    readonly action?: { label: string; href: string } | null;
    /** «Въпрос» / «Решено» on a channel question (#3857). Not on a deleted one. */
    readonly badge?: { label: string; variant: 'info' | 'success' } | null;
    /**
     * The way to this message's answers (#3857). Apart from `action` because
     * it stays in the app, and because it is KEPT on a deleted message: the
     * answers are other people's words and are still there to read.
     */
    readonly thread?: { label: string; href: string } | null;
    /**
     * «Полезно» on a channel post (#3858). `label` carries the word and the
     * count. Without `onToggleHelpful` it is words, not a button — a reader who
     * may not press it still sees the count. Never on a deleted message.
     */
    readonly helpful?: { readonly label: string; readonly mine: boolean } | null;
    readonly onToggleHelpful?: () => void;
    /**
     * A photograph or a voice note carried by this message (channel posts,
     * P9.6; pre-launch ruling 2026-12-21).
     *
     * `src` is an EGRESS ROUTE the caller has already chosen — for a channel
     * post `GET /api/social/channel-posts/{id}/attachment`, which authorises
     * by MEMBERSHIP and refuses a banned member (#3719). This component never
     * builds a URL: which route serves the bytes is an authorisation decision,
     * and a primitive that guessed it would be a second spelling of it.
     *
     * `withheld` is the honest state for a reader the route WOULD refuse — a
     * non-member reading a public channel. The API contract forbids a broken
     * player or an image placeholder for them, and an empty bubble would read
     * as a post with nothing in it, so the caller passes one sentence saying
     * why there is nothing to show.
     *
     * NOT rendered on a deleted message: the view already strips the
     * attachment of a hidden post, and this is the second layer.
     */
    readonly attachment?:
        | { readonly kind: 'image' | 'audio'; readonly src: string; readonly label: string }
        | { readonly kind: 'withheld'; readonly label: string }
        | null;
    /**
     * The preview of a link sent with a direct message (#3857): the page's own
     * title and description as stored when it was sent. No picture, because the
     * API stores none, and loading one from the other site would tell it who
     * is reading. NOT rendered on a deleted message, like `action`.
     */
    readonly linkCard?: {
        readonly url: string;
        readonly title: string | null;
        readonly description: string | null;
    } | null;
    readonly createdAt: Date;
    readonly editedAt?: Date | null;
    readonly deletedAt?: Date | null;
    /**
     * Deleted with no timestamp — see `TimelineMessage.deleted` (#2939). ORed
     * with `deletedAt` rather than replacing it, so the DM path is untouched.
     */
    readonly deleted?: boolean;
    /** When the other person saw this message (OD19). Only on one's own. */
    readonly seenAt?: Date | null;
    /** Written by the reader themselves. Decides the side and the tone. */
    readonly mine: boolean;
    /** The message above is from the same sender — drop the sender line. */
    readonly grouped?: boolean;
    /** Shown on the first bubble of a run from the other party. */
    readonly senderLabel?: string | null;
    readonly reactions?: readonly { readonly userId: string; readonly emoji: string }[];
    /**
     * Open the reaction picker for this message. The picker itself belongs to
     * the page (P8.4) — this component decides WHEN it is asked for, not what
     * it contains. Omitted ⇒ neither the gesture nor the button renders.
     */
    readonly onRequestReactions?: () => void;
    /** Accessible name for the reaction control. Required when it renders. */
    readonly reactionsLabel?: string;
    /**
     * «Сигнализирай» for THIS message (#2833). The dialog belongs to the page,
     * as the reaction picker does. Omitted ⇒ no control.
     *
     * Gated HERE rather than by the caller, because P5.3's rule is about the
     * control and not about one surface: it is never offered on your OWN
     * message — `remove` is the control for that, and offering both reads as a
     * choice between them — nor on a DELETED one, which has nothing to capture
     * and whose snapshot would be an empty body indistinguishable from a
     * capture failure. A caller that passes the callback unconditionally still
     * gets the rule.
     */
    readonly onRequestReport?: () => void;
    /** Accessible name for the report control. Required when it renders. */
    readonly reportLabel?: string;
    /**
     * «Блокирай потребителя» for THIS message's sender. The dialog belongs to
     * the page, as the report dialog does. Omitted ⇒ no control.
     *
     * Gated here exactly as `onRequestReport` is — never on your own message
     * (the API refuses a self-block) and never on a deleted one, whose author
     * line is withheld so the reader does not know who they would be blocking.
     * A caller that must not offer it on some messages (a platform-written
     * channel CARD) omits it for those.
     */
    readonly onRequestBlock?: () => void;
    /** Accessible name for the block control. Required when it renders. */
    readonly blockLabel?: string;
    /**
     * Delete THIS message (#3853) — the mirror of the two above: only ever on
     * your OWN message, and never on one already deleted. The undo window
     * belongs to the caller. Omitted ⇒ no control.
     */
    readonly onRequestDelete?: () => void;
    /** Accessible name for the delete control. Required when it renders. */
    readonly deleteLabel?: string;
    /**
     * Correct the words of THIS message (#3859). Only on your OWN, never on a
     * deleted one, and never on a photograph sent without words: the API has
     * no empty text to start from. Omitted ⇒ no control.
     */
    readonly onRequestEdit?: () => void;
    /** Accessible name for the edit control. Required when it renders. */
    readonly editLabel?: string;
    /**
     * Quote THIS message in the composer (#2829). The composer's quoted state
     * belongs to the page, as the reaction picker and the report dialog do.
     * Omitted ⇒ neither the gesture nor the button renders.
     *
     * Offered on your OWN message too, unlike «Сигнализирай». Replying to
     * something you said is ordinary in a conversation and carries no
     * ambiguity about which control you meant — the argument that keeps
     * `onRequestReport` off own messages is that `remove` is the control for
     * those, and there is no competing reply control to confuse it with.
     *
     * NOT offered on a deleted message: `replyTo` would render as «изтрито»
     * before anybody read what was being answered, and the API accepts a
     * deleted target precisely so a reply SURVIVES a retraction — not so one
     * can be started against a message with nothing left in it.
     */
    readonly onRequestReply?: () => void;
    /** Accessible name for the reply control. Required when it renders. */
    readonly replyLabel?: string;
    /**
     * The message this one answers, from `DirectMessageView.replyTo`.
     *
     * `deleted` is a FIELD and not inferred from a null `body`, because a
     * photo-only message has a null body too (P8.6 made the column nullable).
     * Reading only `body` would render «изтрито» over a photograph.
     */
    readonly replyTo?: {
        readonly senderLabel?: string | null;
        readonly body: string | null;
        readonly deleted: boolean;
    } | null;
    /**
     * Where one's own message is while the server does not have it yet (#4079):
     * «Чака сигнал», or why it was not sent, with what the person can do. The
     * server knows no such message, so none of the controls above are offered
     * on it whatever callbacks came with it.
     */
    readonly delivery?: {
        readonly label: string;
        /** Said aloud when it changes, and shown as an error. */
        readonly failed?: boolean;
        readonly actions?: readonly { readonly label: string; readonly onClick: () => void }[];
    } | null;
}

export function MessageBubble({
    body,
    action,
    badge,
    thread,
    helpful,
    onToggleHelpful,
    attachment,
    linkCard,
    createdAt,
    editedAt,
    deletedAt,
    deleted,
    seenAt,
    mine,
    grouped = false,
    senderLabel,
    reactions,
    onRequestReactions,
    reactionsLabel,
    onRequestReport,
    reportLabel,
    onRequestBlock,
    blockLabel,
    onRequestDelete,
    deleteLabel,
    onRequestEdit,
    editLabel,
    onRequestReply,
    replyLabel,
    replyTo,
    delivery,
}: MessageBubbleProps) {
    const t = useTranslations('chat');
    const { formatDateTime, formatTime } = useDateFormat();
    // Either shape counts. A channel post carries the boolean and no date; a
    // direct message carries the date and no boolean.
    const isDeleted = Boolean(deletedAt) || deleted === true;
    const onServer = !isDeleted && !delivery;

    // A deleted message has nothing to react to, which is the same reason P5.3
    // does not offer «Сигнализирай» on one.
    const canReact = Boolean(onRequestReactions) && onServer;
    // NOT on your own message and NOT on a deleted one — see the prop's
    // docblock. `mine` is the half a caller would forget.
    const canReport = Boolean(onRequestReport) && onServer && !mine;
    // The same two exclusions, for the same reasons — see the prop.
    const canBlock = Boolean(onRequestBlock) && onServer && !mine;
    const canDelete = Boolean(onRequestDelete) && onServer && mine;
    const canEdit = Boolean(onRequestEdit) && onServer && mine && Boolean(body);
    // Own messages INCLUDED — see the prop's docblock for why this one
    // differs from `canReport`.
    const canReply = Boolean(onRequestReply) && onServer;
    const { handlers: pressHandlers, pressing } = useLongPress({
        onLongPress: () => onRequestReactions?.(),
        enabled: canReact,
    });
    const {
        handlers: swipeHandlers,
        offsetPx,
        armed,
    } = useSwipeAction({
        onSwipe: () => onRequestReply?.(),
        enabled: canReply,
    });
    // `composeHandlers`, NEVER two spreads. Both hooks name the same four
    // pointer handlers, and an object spread keeps only the last set — the
    // first gesture then stops working with nothing saying so.
    const gestureHandlers = React.useMemo(
        () => composeHandlers(pressHandlers, swipeHandlers),
        [pressHandlers, swipeHandlers],
    );

    // `MessageReaction` is unique on (message, user, emoji), so the server
    // sends one row PER PERSON. Rendering them one-to-one puts three identical
    // 👍 pills on a message three people liked; what a reader wants is one pill
    // with a count. Insertion order is preserved, so the first emoji used stays
    // leftmost as more people join it.
    const reactionCounts = React.useMemo(() => {
        const counts = new Map<string, number>();
        for (const r of reactions ?? []) counts.set(r.emoji, (counts.get(r.emoji) ?? 0) + 1);
        return [...counts.entries()];
    }, [reactions]);

    return (
        <div
            className={cn(
                'flex w-full',
                mine ? 'justify-end' : 'justify-start',
                // The group gap, which is the whole visual point of grouping:
                // `tight` within a run, `default` between runs.
                grouped ? 'mt-tight' : 'mt-default',
            )}
        >
            <div className="group flex max-w-[85%] flex-col gap-0.5">
                {!mine && !grouped && senderLabel ? (
                    <span className="px-1 text-xs text-content-muted">{senderLabel}</span>
                ) : null}

                {/*
                  * The QUOTE, above the body and inside the same column, so it
                  * moves with the bubble and reads as part of the message
                  * rather than as a sibling of it.
                  *
                  * `replyTo.deleted` is read rather than `!replyTo.body`,
                  * because a photo-only message also has a null body. Both
                  * states render a muted line; only one of them says the
                  * message was taken back.
                  */}
                {replyTo ? (
                    <div
                        role="group"
                        aria-label={t('replyingTo')}
                        className={cn(
                            // `border-l` rather than a full box: a quote is a
                            // fragment of the conversation, not a second
                            // discrete surface, and `border-border-default` is
                            // reserved for those (and carries a downward
                            // budget ratchet).
                            'max-w-full truncate border-l-2 border-border-subtle px-2 py-0.5',
                            'text-xs text-content-muted',
                        )}
                    >
                        {replyTo.senderLabel ? (
                            <span className="font-[560]">{replyTo.senderLabel}: </span>
                        ) : null}
                        {replyTo.deleted ? (
                            <span className="italic">{t('messageDeleted')}</span>
                        ) : (
                            // No words and not deleted: it was a photograph.
                            replyTo.body || t('photoAttachment')
                        )}
                    </div>
                ) : null}

                <div
                    {...(canReact || canReply ? gestureHandlers : {})}
                    style={offsetPx === 0 ? undefined : { transform: `translateX(${offsetPx}px)` }}
                    className={cn(
                        // `border-border-subtle`, which is the DEFAULT tone
                        // and the three-tone rule's own tie-break ("if you
                        // have to ask, the answer is subtle"). The first draft
                        // reached for `border-border-default` arguing a bubble
                        // is a discrete surface; that tone is reserved for a
                        // card's or table's OUTER border, a modal/sheet
                        // boundary and a popover outline, and it carries a
                        // DOWNWARD budget ratchet — so one more costs an
                        // argument, and a bubble already has a background
                        // that separates it. `border-tone-budget` caught it at
                        // 63 against 62.
                        'rounded-lg border border-border-subtle px-3 py-2 text-sm',
                        // `bg-bg-muted` for the reader's own messages,
                        // `bg-bg-default` for the other party's. Both are real
                        // tokens, which is worth stating because the first
                        // draft reached for an emphasis-flavoured background
                        // that does not exist in the scale — Tailwind drops an
                        // unknown class silently, so every own-message bubble
                        // had no background and nothing failed. The token
                        // names are not spelled here beyond the two in use:
                        // naming a non-existent one in prose is what a class
                        // sweep would then find.
                        mine ? 'bg-bg-muted' : 'bg-bg-default',
                        isDeleted && 'italic text-content-muted',
                        // `border-border-emphasis` is reserved for STATE, and a
                        // message being held IS state — the three-tone rule.
                        // A swipe past the threshold is state for the same
                        // reason: it says "release now and this fires".
                        (pressing || armed) && 'border-border-emphasis',
                    )}
                >
                    {!isDeleted && badge ? (
                        <StatusBadge
                            variant={badge.variant}
                            // The tick is for «Решено» alone; an open question has no answer yet.
                            icon={badge.variant === 'success' ? undefined : null}
                            className="mb-tight flex"
                        >
                            {badge.label}
                        </StatusBadge>
                    ) : null}
                    {!isDeleted && attachment ? (
                        <BubbleAttachment attachment={attachment} hasBody={Boolean(body)} />
                    ) : null}
                    {isDeleted ? t('messageDeleted') : body}
                    {!isDeleted && linkCard ? (
                        <BubbleLinkCard card={linkCard} spaced={Boolean(body || attachment)} />
                    ) : null}
                    {/*
                      * The action, INSIDE the bubble and under the body.
                      *
                      * `rel="noreferrer"` as well as `noopener`: the target is
                      * a third-party news site, and the referrer would
                      * otherwise carry the tenant-scoped channel URL the
                      * reader was on.
                      *
                      * `text-content-accent` and `underline` rather than a
                      * `<Button>`: this is a link to elsewhere, not an action
                      * on the post, and the button vocabulary (Epic 51) is for
                      * the latter. `focus-visible` is explicit because the
                      * bubble sets its own tones and an inherited outline is
                      * easy to lose.
                      */}
                    {!isDeleted && action ? (
                        <a
                            href={action.href}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={cn(
                                'mt-tight block text-xs font-[560] underline',
                                // `content-link`, not `content-accent` — there is
                                // no such token, and Tailwind emits NOTHING for a
                                // class naming one, so the link rendered in the
                                // inherited bubble colour with no error anywhere.
                                // jsdom has no Tailwind, so the rendered suite
                                // cannot see this; `no-renegade-color-tokens` can.
                                'text-content-link',
                                'focus-visible:outline focus-visible:outline-2',
                                'focus-visible:outline-offset-2',
                            )}
                        >
                            {action.label}
                        </a>
                    ) : null}
                </div>

                <div
                    className={cn(
                        // Wraps: on a phone the controls are 44px each, and the
                        // time must not be squeezed into two lines beside them.
                        'flex flex-wrap items-center gap-tight px-1 text-xs text-content-muted',
                        mine && 'justify-end',
                    )}
                >
                    {/*
                      * `formatDateTime`, never a raw `toLocaleDateString` —
                      * Epic 58. And no `title=`: Epic 56 reserves hover text
                      * for `<Tooltip>` (`no-ad-hoc-tooltip-title` enforces
                      * it), and the first draft's title repeated the visible
                      * string anyway. `dateTime` is the machine-readable
                      * copy, which is what a `<time>` is for.
                      */}
                    <time dateTime={createdAt.toISOString()} className="whitespace-nowrap">{formatDateTime(createdAt)}</time>
                    {editedAt && !isDeleted ? <span>{t('edited')}</span> : null}
                    {seenAt && mine && !isDeleted ? (
                        // The hour alone on the day the message was written,
                        // which its own time already names; else the date too.
                        <span className="whitespace-nowrap">
                            {t('seenAt', {
                                time: chatDayKey(seenAt) === chatDayKey(createdAt)
                                    ? formatTime(seenAt)
                                    : formatDateTime(seenAt),
                            })}
                        </span>
                    ) : null}
                    {thread ? (
                        <Link
                            href={thread.href}
                            className="inline-flex items-center whitespace-nowrap font-[560] text-content-link underline pointer-coarse:min-h-11 pointer-coarse:px-tight"
                        >
                            {thread.label}
                        </Link>
                    ) : null}
                    {!isDeleted && helpful ? (
                        onToggleHelpful ? (
                            // Always visible: it has no gesture to stand in for it.
                            <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                icon={<ThumbsUp />}
                                aria-pressed={helpful.mine}
                                onClick={onToggleHelpful}
                                className={helpful.mine ? 'text-content-link' : undefined}
                            >
                                {helpful.label}
                            </Button>
                        ) : (
                            <span className="inline-flex items-center gap-tight whitespace-nowrap">
                                <ThumbsUp aria-hidden="true" className="size-[15px]" />
                                {helpful.label}
                            </span>
                        )
                    ) : null}
                    {canReact ? (
                        // `IconAction`, not a hand-rolled icon button: it sets
                        // the `aria-label` from the same string the tooltip
                        // shows, and it inherits the #765 coarse-pointer 44px
                        // floor — a tiny tap target on a phone would be the
                        // defect, not the saving.
                        //
                        // In the DOM always, so Tab reaches it; revealed on
                        // hover or focus so a thread is not a wall of buttons.
                        // `opacity-0` keeps it focusable — `hidden` would not.
                        //
                        // VISIBLE on a coarse pointer although the hold exists:
                        // Android takes a long press on text for selecting it
                        // and cancels the pointer, so the hold cannot be the
                        // only way in on the one Android client there is.
                        <IconAction
                            icon={<MessageSmile />}
                            label={reactionsLabel ?? t('addReaction')}
                            variant="ghost"
                            onClick={onRequestReactions}
                            className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                        />
                    ) : null}
                    {canReply ? (
                        // In the DOM always, so Tab reaches it — the rule
                        // `<SwipeRow>` states and `useLongPress` inherits: a
                        // gesture is invisible to a keyboard and to a screen
                        // reader, so a gesture-only action is one some people
                        // cannot perform. `opacity-0` rather than `hidden`,
                        // because hidden is not focusable.
                        //
                        // FIRST of the three controls, matching the order a
                        // reader is most likely to want them in and keeping
                        // the tab order stable as the other two come and go.
                        <IconAction
                            icon={<ArrowTurnLeft />}
                            label={replyLabel ?? t('replyToMessage')}
                            variant="ghost"
                            onClick={onRequestReply}
                            className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100"
                        />
                    ) : null}
                    {canReport ? (
                        // Same treatment as the reaction control: in the DOM
                        // always so Tab reaches it, revealed on hover or focus,
                        // `opacity-0` rather than `hidden` because hidden is
                        // not focusable. No gesture for this one — a long press
                        // already means reactions, and two gestures on one
                        // bubble is a guess about which the operator made.
                        //
                        // VISIBLE on a coarse pointer, unlike the reply
                        // control, which has a swipe there; this one
                        // deliberately has no gesture,
                        // so `group-hover` — which a touch screen never
                        // satisfies — left it an invisible tap target. On
                        // Android the web is the only client (pre-launch
                        // ruling 2026-12-21), and a safety control a person
                        // cannot see is one they cannot use.
                        <IconAction
                            icon={<Flag />}
                            label={reportLabel ?? t('reportMessage')}
                            variant="ghost"
                            onClick={onRequestReport}
                            className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                        />
                    ) : null}
                    {canBlock ? (
                        // Beside «Сигнализирай» and treated the same way,
                        // touch visibility included, for the same reason.
                        <IconAction
                            icon={<UserXmark />}
                            label={blockLabel ?? t('blockSender')}
                            variant="ghost"
                            onClick={onRequestBlock}
                            className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                        />
                    ) : null}
                    {canEdit ? (
                        <IconAction
                            icon={<Pen2 />}
                            label={editLabel ?? t('editMessage')}
                            variant="ghost"
                            onClick={onRequestEdit}
                            className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                        />
                    ) : null}
                    {canDelete ? (
                        // No gesture, so visible on touch like its neighbours.
                        <IconAction
                            icon={<Trash />}
                            label={deleteLabel ?? t('deleteMessage')}
                            variant="ghost"
                            onClick={onRequestDelete}
                            className="opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"
                        />
                    ) : null}
                </div>

                {delivery ? (
                    <div className="flex flex-wrap items-center justify-end gap-tight px-1 text-xs">
                        <span
                            role="status"
                            className={delivery.failed ? 'text-content-error' : 'text-content-muted'}
                        >
                            {delivery.label}
                        </span>
                        {delivery.actions?.map((a) => (
                            <Button key={a.label} type="button" variant="ghost" size="sm" onClick={a.onClick}>
                                {a.label}
                            </Button>
                        ))}
                    </div>
                ) : null}

                {reactionCounts.length > 0 ? (
                    <div className={cn('flex gap-tight px-1', mine && 'justify-end')}>
                        {reactionCounts.map(([emoji, count]) => (
                            <span
                                key={emoji}
                                className="rounded-full border border-border-subtle px-1.5 text-xs"
                            >
                                {emoji}
                                {count > 1 ? ` ${count}` : ''}
                            </span>
                        ))}
                    </div>
                ) : null}
            </div>
        </div>
    );
}

/**
 * The attachment inside a bubble.
 *
 * `next/image` with `unoptimized`, not a bare `<img>`: the egress route
 * answers `no-store` and authorises per request, so the optimizer must not
 * fetch and cache it server-side — `unoptimized` makes the browser request the
 * route itself, with the reader's own session. The box is one fixed size,
 * whatever the photograph's shape: the API sends no dimensions, and a box that
 * grew as each photo landed would move the conversation under the reader. It
 * is square so that an upright photograph, a phone's usual one, stays readable.
 *
 * `preload="none"` on the recording: a busy channel would otherwise download
 * every voice note on paint, on rural LTE, for recordings nobody pressed.
 */
function BubbleAttachment({
    attachment,
    hasBody,
}: {
    attachment: NonNullable<MessageBubbleProps['attachment']>;
    hasBody: boolean;
}) {
    const t = useTranslations('chat');
    const [failed, setFailed] = React.useState(false);
    const spacing = hasBody ? 'mb-tight' : undefined;
    if (attachment.kind === 'withheld') {
        return (
            <p className={cn('text-xs italic text-content-muted', spacing)}>
                {attachment.label}
            </p>
        );
    }
    if (attachment.kind === 'audio') {
        return (
            <audio
                controls
                preload="none"
                src={attachment.src}
                aria-label={attachment.label}
                className={cn('block w-full max-w-xs', spacing)}
            />
        );
    }
    if (failed) {
        return (
            <p className={cn('text-xs italic text-content-muted', spacing)}>
                {t('photoLoadFailed')}
            </p>
        );
    }
    return (
        <Image
            src={attachment.src}
            alt={attachment.label}
            width={320}
            height={320}
            unoptimized
            // `Capture`: given a plain `onError`, next/image sets the `src` a
            // second time, which can ask an uncached route for the photo twice.
            onErrorCapture={() => setFailed(true)}
            className={cn('block h-80 w-80 max-w-full rounded-md object-contain', spacing)}
        />
    );
}

/**
 * The link card inside a bubble. One link over the whole card, so it has one
 * name and one tap target. Only an `https:` address becomes a link: the server
 * stores no other, and this is the last place that could be wrong about it.
 *
 * `nofollow` as well as `noopener noreferrer`: the address is one person's
 * words to another, not a page this product recommends.
 */
function BubbleLinkCard({
    card,
    spaced,
}: {
    card: NonNullable<MessageBubbleProps['linkCard']>;
    spaced: boolean;
}) {
    const url = httpsUrlOf(card.url);
    if (!url) return null;
    return (
        <a
            href={card.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className={cn(
                'block min-w-0 rounded-md border border-border-subtle px-2 py-tight',
                'pointer-coarse:min-h-11',
                'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2',
                spaced && 'mt-tight',
            )}
        >
            {card.title ? (
                <span className="line-clamp-2 break-words font-[560]">{card.title}</span>
            ) : null}
            {card.description ? (
                <span className="line-clamp-2 break-words text-xs text-content-muted">
                    {card.description}
                </span>
            ) : null}
            <span className="block truncate text-xs text-content-link underline">{url.host}</span>
        </a>
    );
}

function httpsUrlOf(raw: string): URL | null {
    try {
        const url = new URL(raw);
        return url.protocol === 'https:' ? url : null;
    } catch {
        return null;
    }
}
