/**
 * What a reader is shown for a channel post's photograph or voice note
 * (P9.6's read half on the web — pre-launch ruling 2026-12-21).
 *
 * ## The bytes are behind MEMBERSHIP, the post is not
 *
 * `channel_post_select` admits any authenticated caller, so a non-member
 * reading a channel sees that a post carries an attachment. The bytes come from
 * `GET /api/social/channel-posts/{id}/attachment`, which refuses a non-member
 * AND a banned member (#3719) with the same 404 a missing post gets. The API
 * contract says a client must not render a broken player for a reader the
 * route will refuse, so this decides BEFORE a request is made:
 *
 *   member, not banned  → the egress route
 *   anyone else         → `withheld`: one sentence, no request
 *   membership unknown  → nothing yet (the directory read has not answered)
 *
 * A CLOSED channel is absent from the directory, so the caller reads its own
 * membership from `closed` beside it: a member keeps the photos.
 *
 * The third state is not folded into either neighbour: rendering the route
 * would fire a request the server may refuse, and rendering `withheld` would
 * tell a member they are not one for the length of one network round trip.
 *
 * ## The route is spelled ONCE, here
 *
 * The feed and the permalink/thread page both render attachments. Which route
 * serves the bytes is an authorisation decision, and two spellings of it is
 * how one surface comes to fetch from a path the other was moved off. The
 * LITERAL person-scoped path, never `useTenantApiUrl()` — channel policies key
 * on `app.user_id`, and a tenant route would read zero rows with no error
 * (#1664).
 *
 * Pure: no React, no next-intl. The caller passes its own labels.
 */

/** `ChannelPostView.attachment` on the wire. Null on text-only and hidden posts. */
export interface ChannelAttachmentWire {
    mime: string;
    bytes: number;
    durationMs: number | null;
}

/** The two facts the decision needs from the directory read. */
export interface ChannelMembershipWire {
    joined: boolean;
    banned: boolean;
}

export interface AttachmentLabels {
    photo: string;
    voice: string;
    membersOnly: string;
    /** For a banned reader, who cannot act on «join the channel» (#3785). */
    banned: string;
}

export type ChannelAttachmentView =
    | { kind: 'image' | 'audio'; src: string; label: string }
    | { kind: 'withheld'; label: string };

export function channelAttachmentSrc(postId: string): string {
    return `/api/social/channel-posts/${encodeURIComponent(postId)}/attachment`;
}

export function channelAttachmentView(
    post: { id: string; deleted: boolean; attachment?: ChannelAttachmentWire | null },
    membership: ChannelMembershipWire | undefined,
    labels: AttachmentLabels,
): ChannelAttachmentView | undefined {
    // A hidden post's view already carries no attachment; checked again so a
    // future server change cannot make this the layer that leaks it.
    if (post.deleted || !post.attachment) return undefined;
    if (!membership) return undefined;
    if (!membership.joined || membership.banned) {
        return { kind: 'withheld', label: membership.banned ? labels.banned : labels.membersOnly };
    }
    // The SNIFFED type recorded at upload decides, never a guess from the
    // post kind: the route serves with `nosniff`, so a wrong guess is a broken
    // element rather than a corrected one. Anything that is neither an image
    // nor audio is not rendered at all.
    const mime = post.attachment.mime.toLowerCase();
    if (mime.startsWith('image/')) {
        return { kind: 'image', src: channelAttachmentSrc(post.id), label: labels.photo };
    }
    if (mime.startsWith('audio/')) {
        return { kind: 'audio', src: channelAttachmentSrc(post.id), label: labels.voice };
    }
    return undefined;
}
