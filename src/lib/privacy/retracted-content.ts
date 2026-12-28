/**
 * What an author's own deletion writes on a direct message and on a channel
 * post. One definition each, because a deletion re-applied after a restore
 * (#3762) must leave exactly what the first one did.
 */

/** Everything the message held goes; the row stays, as both people's record. */
export function retractedMessageData(at: Date) {
    return {
        deletedAt: at,
        body: '',
        attachmentKey: null,
        attachmentMime: null,
        attachmentBytes: null,
        attachmentSha256: null,
        // The link card goes with it. A retracted message keeping its card
        // would still show what was shared, which is the disclosure the
        // retraction is for.
        linkUrl: null,
        linkTitle: null,
        linkDescription: null,
        linkFetchedAt: null,
    };
}

export function retractedPostData(at: Date) {
    return {
        deletedAt: at,
        body: '',
        attachmentKey: null,
        attachmentMime: null,
        attachmentBytes: null,
        attachmentSha256: null,
        attachmentDurationMs: null,
    };
}
