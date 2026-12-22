'use client';

/**
 * «Сигнализирай» and «Блокирай потребителя» on channel posts — the feed and
 * the permalink/thread page (pre-launch ruling 2026-12-21).
 *
 * ONE hook for both surfaces, because the rules are disclosure and safety
 * rules rather than layout, and a second spelling of them is how one view
 * comes to offer a control the other withholds (#2961's shape).
 *
 * ## Which posts carry which control
 *
 *   «Сигнализирай»  every post that is not your own and not hidden. The
 *                   bubble enforces both exclusions itself (P5.3), so this
 *                   passes the callback unconditionally. NOT flag-gated: a
 *                   DSA Art 16 notice cannot default off. Subject kind
 *                   `CHANNEL_POST`, which the capture resolves without a
 *                   participation check because a channel is public.
 *   «Блокирай»      the same posts, MINUS platform-written CARDS (their author
 *                   is the system user — blocking it would hide every card
 *                   from you and is not a decision about a person), and only
 *                   while `social.person-blocks` is on, resolved on the server.
 *
 * ## The block is P5.2b's, unchanged
 *
 * Same `UserBlock` row, same `/api/social/blocks` route. In a channel its
 * visible effect is that the person's posts leave the blocker's feed, thread
 * and search — `blockedByMe` filters IN the query — so the caller refetches
 * once the dialog reports success. The blocked person is told nothing.
 *
 * ## Ids, not posts, in state
 *
 * `MessageTimeline` deliberately memoises its row renderer without the report
 * callbacks in its deps, so the callback it holds may be a stale closure. It
 * therefore only ever records an ID; the sender is resolved at render time
 * from the current posts, which is also why a post that vanished between the
 * tap and the render simply closes the dialog.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { BlockPersonDialog } from '@/components/trust-safety/BlockPersonButton';
import { ReportDialog } from '@/components/trust-safety/ReportDialog';

export interface SafetyPost {
    id: string;
    authorUserId: string;
    deleted: boolean;
    /** Present (non-null) on a platform-written card. */
    card?: unknown;
}

export function useChannelPostSafety({
    posts,
    myUserId,
    personBlocksEnabled,
    onBlocked,
}: {
    posts: readonly SafetyPost[];
    myUserId: string;
    personBlocksEnabled: boolean;
    onBlocked: () => void;
}) {
    const tReport = useTranslations('trustSafety.report');
    const tChat = useTranslations('chat');
    const [reportingId, setReportingId] = React.useState<string | null>(null);
    const [blockingId, setBlockingId] = React.useState<string | null>(null);

    // Stable identities: the timeline holds the first one it is given.
    const requestReport = React.useCallback((id: string) => setReportingId(id), []);
    const requestBlock = React.useCallback((id: string) => setBlockingId(id), []);

    const blockTarget = blockingId
        ? posts.find((p) => p.id === blockingId && !p.deleted && p.authorUserId !== myUserId)
        : undefined;

    const isBlockable = React.useCallback(
        (p: SafetyPost) => personBlocksEnabled && p.card == null,
        [personBlocksEnabled],
    );

    const dialogs = (
        <>
            {reportingId ? (
                <ReportDialog
                    open
                    setOpen={(next) => {
                        const open = typeof next === 'function' ? next(true) : next;
                        if (!open) setReportingId(null);
                    }}
                    subjectKind="CHANNEL_POST"
                    subjectId={reportingId}
                />
            ) : null}
            {blockTarget ? (
                <BlockPersonDialog
                    open
                    setOpen={(open) => {
                        if (!open) setBlockingId(null);
                    }}
                    blockedUserId={blockTarget.authorUserId}
                    context="channel"
                    onChanged={onBlocked}
                />
            ) : null}
        </>
    );

    return {
        dialogs,
        isBlockable,
        timelineProps: {
            onRequestReport: requestReport,
            reportLabel: tReport('triggerAria'),
            // Undefined when the flag is off, so no control renders at all —
            // not a disabled one, which would advertise a feature that is dark.
            onRequestBlock: personBlocksEnabled ? requestBlock : undefined,
            blockLabel: tChat('blockSender'),
        },
    };
}
