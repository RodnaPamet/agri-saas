/**
 * Channel voice notes and photographs — P9.6 (#2940).
 *
 * ## The RECORD-LESS upload class, and why that is forced rather than chosen
 *
 * `FileRecord.tenantId` is NOT NULL and a channel has no tenant. Filing a
 * channel recording under the author's current farm would make it a farm
 * record — and then hide it from members in other tenants, because
 * `FileRecord` is RLS-scoped by tenant. So there is no `FileRecord`, which has
 * two consequences CLAUDE.md's upload convention states as a pair:
 *
 *   * **`scanOrRefuse` runs BEFORE the write.** The record-backed shape is
 *     allowed to store first because the download route asks
 *     `isDownloadAllowed` on the way out; here nothing carries a `scanStatus`
 *     and nothing downstream could consult one, so the scan IS the gate.
 *   * **Egress authorises by MEMBERSHIP.** The DM photo authorises by
 *     participation; the same shape with the channel's own audience.
 *
 * ## «max 2:00» — the BYTE CEILING is the cap, the duration is metadata
 *
 * #2940 asks which measure is authoritative and says a cap the recorder
 * enforces is a suggestion. The answer: the server sees bytes, not seconds, so
 * `VOICE_NOTE_MAX_BYTES` is the enforceable cap and `attachmentDurationMs` is a
 * validated claim stored so the UI can size a scrubber without downloading the
 * file.
 *
 * **What that does and does not bound, stated plainly.** The ceiling bounds
 * STORAGE AND BANDWIDTH exactly. It bounds DURATION only approximately: a
 * caller who encodes speech at 8 kbps can fit far more than two minutes under
 * it, and one who sends 320 kbps stereo will be refused well short of two
 * minutes. Enforcing seconds exactly would mean decoding the container
 * server-side, which this does not do — `mime-sniff` is explicitly "a
 * magic-number check, not a parser", and adding an audio decoder to an upload
 * path is a larger attack surface than the cap is worth.
 *
 * So a declared duration is NOT evidence. It is refused when it is absent,
 * zero, negative or over the cap, which stops a client writing nonsense into a
 * column the UI reads — and nothing more than that is claimed for it.
 *
 * The website's file is the exception (#3857): `voice-note-wav` allows one
 * layout, so its length is COUNTED from the samples and the claim is not used.
 *
 * ## What an AV scan of an audio container establishes
 *
 * Less than it sounds, and it is still the right gate. ClamAV matches known
 * signatures; against an m4a or an Ogg page that means **"these bytes are not a
 * known-malicious payload"**, not "this is a valid recording" and not "this
 * audio is safe to decode". The decoder on the far side is the phone's, and
 * the thing the scan protects against is a payload dressed as a recording.
 * Stated here because #2940 asks it to be, and because a PR that implied more
 * would be the kind of claim `a-claim-is-a-liability-for-its-breadth` names.
 *
 * ## AUDIO METADATA IS NOT STRIPPED, and nothing in this repo strips it
 *
 * `stripImageMetadata` handles images and `stripPdfMetadata` PDFs; each returns
 * the other's formats untouched, and neither touches an audio container. An m4a
 * can carry an `©too`/encoder tag and, on some recorders, a location atom.
 *
 * A photograph on this path IS stripped, through the shared helper, because a
 * farm photo carries GPS and a parcel location is exactly what must not
 * travel. A voice note is not, and the honest consequence is that a recording
 * made by an app that writes location into the container would carry it. #3044
 * tracks that; it is a real gap and it is smaller than the photo one, since a
 * voice note is recorded in the app rather than picked from a library.
 */
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import { codedBadRequest, codedForbidden, codedNotFound } from '@/lib/errors/types';
import { runInUserContext } from '@/lib/db-context';
import { getStorageProvider, type ByteRange } from '@/lib/storage';
import { SOCIAL_PHOTO_MAX_DIMENSION, stripImageMetadata } from '@/lib/images/strip-metadata';
import { VOICE_NOTE_MAX_MS, VOICE_WAV_MIME, voiceWavDurationMs } from '@/lib/channels/voice-note-wav';
import { sniffMimeType } from '@/lib/storage/mime-sniff';
import { scanOrRefuse } from '@/lib/upload/ingest';
import { assertChatMediaRoom, recordingChatMedia, reserveChatMedia } from '@/lib/upload/person-media-quota';

import type { UserContext } from '../types';
import {
    assertMayPost,
    cleanCaption,
    queueChannelActivityNotify,
    recordMentions,
    replayOf,
    resolveMentionable,
    withReplayOnRace,
} from './channels';
import { resolveActingFarmId } from './person-attribution';

/**
 * A photograph takes the SAME ceiling as an avatar and a DM photo.
 *
 * Not a new ruling: the owner set 4 MB for an avatar on 2026-10-16, reasoning
 * that a photo straight off an iPhone is 1–3 MB. A channel photograph is the
 * same artefact from the same camera, so it takes the same number rather than a
 * third one somebody would later have to reconcile.
 */
export const CHANNEL_PHOTO_MAX_BYTES = 4 * 1024 * 1024;

/**
 * The voice note ceiling, DERIVED rather than picked.
 *
 * Two minutes of speech is the phase's cap. AAC-LC mono at 64 kbps — what
 * `AVAudioRecorder` produces by default for voice — is 8 KB/s, so 120 s is
 * ~960 KB. 1.5 MB clears that with room for a VBR peak and a container header,
 * and refuses a stereo 192 kbps recording at about 65 seconds.
 *
 * That asymmetry is the point and is why the docblock above calls this a
 * storage bound rather than a duration one: the number is chosen so an HONEST
 * two-minute recording always fits, not so a dishonest one is caught.
 */
export const VOICE_NOTE_MAX_BYTES = Math.floor(1.5 * 1024 * 1024);

/** «max 2:00» as the phase states it. The website's recorder stops at it too. */
export { VOICE_NOTE_MAX_MS };

/** What a channel photograph may be — the DM photo allowlist, unchanged. */
const PHOTO_ACCEPTED = new Set(['image/jpeg', 'image/png', 'image/webp']);

/**
 * What a voice note may be.
 *
 * `audio/webm` is deliberately absent: its EBML magic is shared with
 * video/webm and the two cannot be separated without parsing the track list,
 * so accepting it would let a video through a cap written for speech. See
 * `mime-sniff`'s own note — iOS records m4a natively, which is the client this
 * unblocks. A browser that records WebM writes `voice-note-wav`'s file from it
 * before sending, which is recognised by its whole header rather than here: no
 * other WAV is taken.
 */
const AUDIO_ACCEPTED = new Set(['audio/mp4', 'audio/ogg']);

const EXTENSION: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'audio/mp4': 'm4a',
    'audio/ogg': 'ogg',
    [VOICE_WAV_MIME]: 'wav',
};


/**
 * Atom and tag names that carry a LOCATION, in the two containers accepted.
 *
 * `©xyz` is the QuickTime/MP4 user-data atom holding an ISO-6709 coordinate
 * string; `loci` is the 3GPP location box; `LOCATION=` is the Vorbis comment
 * field name for Ogg.
 *
 * `©` is U+00A9, which in a container is the single byte 0xA9 — these are
 * matched against a `latin1` reading of the buffer for that reason, not utf8,
 * where 0xA9 alone is invalid and would decode to a replacement character that
 * matches nothing.
 */
const LOCATION_MARKERS: readonly string[] = ['\u00a9xyz', 'loci', 'LOCATION='];

/**
 * Refuse a recording that carries where it was made — #3044.
 *
 * ## Why REFUSE rather than strip
 *
 * agrent-ios measured the recorder this product actually uses — Core Audio's
 * AAC m4a writer at the phone's settings, mono 22.05 kHz 64 kbps, which is
 * what `AVAudioRecorder` produces: brand `M4A `, and `©too`, `©xyz`, `loci`,
 * `©day` and `ilst` all ABSENT. There is no metadata box at all.
 *
 * So the gap this guards was real in principle and empty in practice, and a
 * stripper would have been a new container parser on an upload path, written
 * to remove atoms that are not there. A marker scan costs one substring search
 * over a buffer already in memory and adds no decoder, while enforcing the
 * property that matters: a recording made somewhere should not carry where.
 *
 * ## Why LOCATION only
 *
 * `©too` names an encoder or a device model, and a future recorder may write
 * one legitimately — refusing it would reject honest recordings for no privacy
 * gain, and a control that fires on honest input is one somebody switches off.
 * A location atom is different in kind: it is what a parcel's coordinates
 * would travel in, which is what `stripImageMetadata` exists to stop on the
 * photograph path.
 *
 * ## Why the SERVER, when the phone checks too
 *
 * agrent-ios refuses before upload, which is the right place for a fast
 * failure and not the place for the guarantee: #2940's own argument about
 * «max 2:00» is that a control enforced in the recorder is a suggestion, and
 * this endpoint is person-scoped and reachable by anything holding a session.
 *
 * ## What it does NOT establish
 *
 * That the recording carries no location at all. A coordinate in a
 * codec-private box, or in the audio itself, is not something a marker scan
 * can see — `mime-sniff`'s note applies, this is a byte-level check and not a
 * parser. It refuses the containers' STANDARD places for a coordinate, which
 * is where a recorder that wrote one would put it.
 */
function refuseIfLocated(bytes: Buffer): void {
    const text = bytes.toString('latin1');
    if (LOCATION_MARKERS.some((marker) => text.includes(marker))) {
        throw codedBadRequest(
            'VOICE_NOTE_HAS_LOCATION',
            'That recording carries the place it was made. Record it again with location off.',
        );
    }
}

function notThere(): never {
    throw codedNotFound('CHANNEL_POST_NOT_FOUND', 'That post does not exist.');
}

function mediaKey(channelId: string, id: string, mime: string): string {
    return `channel/${channelId}/${id}.${EXTENSION[mime] ?? 'bin'}`;
}

export interface PostedMedia {
    readonly postId: string;
    readonly createdAt: Date;
}

/** What the text post takes too, with the same meaning (`postToChannel`). */
interface PostAs {
    /** «Въпрос» when `QUESTION`: a photograph of a sick plant is mostly one. */
    kind?: 'POST' | 'QUESTION';
    /** The farm to post as, by slug. Absent, the post carries no farm. */
    tenantSlug?: string;
    /** The people the caption names, as on a text post. Five at most. */
    mentionUserIds?: readonly string[];
    idempotencyKey?: string;
}

/**
 * Shared door: the three refusals every upload on this path gives, in the
 * order that refuses soonest.
 *
 * The SHARED upload codes, not a `CHANNEL_UPLOAD_*` family of my own — the DM
 * photo path records why: a client switching on a refusal should not have to
 * learn that a photograph in a channel reports a size limit differently from
 * every other upload in the product.
 */
function checkBytes(
    bytes: Buffer,
    max: number,
    accepted: Set<string>,
    what: string,
    /** A type the caller has already established from the bytes. */
    known: string | null = null,
): string {
    if (bytes.byteLength === 0) {
        throw codedBadRequest('FILE_EMPTY', 'That file is empty.');
    }
    if (bytes.byteLength > max) {
        throw codedBadRequest('FILE_TOO_LARGE', `That ${what} is too large.`);
    }
    // SNIFFED, not trusted. A declared content-type is the caller's claim; the
    // magic number is the file.
    if (known) return known;
    const sniffed = sniffMimeType(bytes);
    if (!sniffed || !accepted.has(sniffed)) {
        throw codedBadRequest('FILE_TYPE_NOT_ALLOWED', `That is not a ${what} we accept.`);
    }
    return sniffed;
}

/**
 * Post a photograph, with an optional caption.
 *
 * The caption is optional because the CHECK constraint accepts a row with an
 * attachment and no text — a photograph alone is a complete post.
 */
export async function postChannelPhoto(
    ctx: UserContext,
    channelId: string,
    input: PostAs & { bytes: Buffer; body?: string | null },
): Promise<PostedMedia> {
    // A retry whose first answer was lost returns the first post (#3195) —
    // checked FIRST, before slow mode, which would otherwise refuse the retry
    // of a post that already exists, and before the bytes are scanned and
    // stored a second time.
    const replay = await replayOf(ctx.userId, input.idempotencyKey, mediaTarget(channelId));
    if (replay) return { postId: replay.id, createdAt: replay.createdAt };

    const sniffed = checkBytes(input.bytes, CHANNEL_PHOTO_MAX_BYTES, PHOTO_ACCEPTED, 'photograph');
    // The caption is refused or cleaned BEFORE any work, like the bytes (#3209).
    const caption = cleanCaption(input.body);

    // MEMBERSHIP BEFORE ANY WORK. Refusing early means a non-member cannot
    // make the server decode an image, which is the cheap-work-for-an-outsider
    // shape the rate limiter cannot help with.
    await assertPostable(ctx, channelId);
    const authorTenantId = await resolveActingFarmId(ctx.userId, input.tenantSlug);
    // As for a text post: people named in the caption are told (#3858).
    const mentioned = await resolveMentionable(channelId, ctx.userId, input.mentionUserIds ?? []);
    // Early and lock-free; the insert decides.
    await assertChatMediaRoom(ctx, input.bytes.byteLength);

    // SCAN FIRST, on the ORIGINAL bytes. `uploads-strip-image-metadata` gives
    // the reason: stripping DECODES caller bytes with libvips, so the scan must
    // precede it. The exposure is the decoder itself, not what the scanner
    // sees.
    await scanOrRefuse(input.bytes, {
        component: 'channel-media',
        subjectId: channelId,
        // REQUIRED without a default (#1811) so a new upload surface does not
        // compile until it says who can read the bytes. A channel attachment is
        // readable by that channel's members.
        exposure: 'private',
    });

    // THEN strip — a farm photograph carries GPS, and a parcel location is
    // exactly what must not travel. The helper PRESERVES the format; the DM
    // path records what assuming a WebP conversion cost.
    // An animated or multi-page image is REFUSED rather than passed through —
    // the helper's pass-through keeps its metadata, and every member would
    // receive it.
    const stripped = await stripImageMetadata(input.bytes, sniffed, {
        component: 'channel-media',
        refuseMultiPage: true,
        maxDimension: SOCIAL_PHOTO_MAX_DIMENSION,
    });

    return writePost(ctx, channelId, {
        bytes: stripped.bytes,
        mime: sniffed,
        body: caption,
        durationMs: null,
        authorTenantId,
        kind: input.kind,
        mentioned,
        idempotencyKey: input.idempotencyKey,
    });
}

/**
 * Post a voice note. The duration is the client's claim, validated — except
 * for the website's file, whose length is counted.
 */
export async function postChannelVoiceNote(
    ctx: UserContext,
    channelId: string,
    input: PostAs & { bytes: Buffer; durationMs: number; body?: string | null },
): Promise<PostedMedia> {
    // As for a photograph: a keyed retry returns the first post (#3195).
    const replay = await replayOf(ctx.userId, input.idempotencyKey, mediaTarget(channelId));
    if (replay) return { postId: replay.id, createdAt: replay.createdAt };

    const counted = voiceWavDurationMs(input.bytes);
    const sniffed = checkBytes(
        input.bytes, VOICE_NOTE_MAX_BYTES, AUDIO_ACCEPTED, 'recording', counted === null ? null : VOICE_WAV_MIME,
    );
    const durationMs = counted ?? input.durationMs;
    const caption = cleanCaption(input.body);

    /*
     * The duration is checked even though it is not the cap, because the UI
     * reads it: a zero, a negative or a 40-minute claim would render a scrubber
     * nobody can use. `VOICE_NOTE_TOO_LONG` is its own code rather than
     * `FILE_TOO_LARGE`, because the two refusals have different remedies — one
     * says record less, the other says the file is too big, and a client that
     * showed "too large" for a 2:01 recording would send somebody looking for a
     * compression setting.
     */
    if (!Number.isInteger(durationMs) || durationMs <= 0) {
        throw codedBadRequest('VOICE_NOTE_DURATION_REQUIRED', 'That recording has no length.');
    }
    if (durationMs > VOICE_NOTE_MAX_MS) {
        throw codedBadRequest('VOICE_NOTE_TOO_LONG', 'That recording is longer than two minutes.');
    }

    // BEFORE the channel reads and before the AV scan, because it is the
    // cheapest refusal of the three: an upload that cannot be stored never
    // reaches a database round trip or ClamAV. Not for the website's file: it
    // has no place for one, and four letters can turn up in a million samples.
    if (counted === null) refuseIfLocated(input.bytes);

    await assertPostable(ctx, channelId);
    const authorTenantId = await resolveActingFarmId(ctx.userId, input.tenantSlug);
    // As for a text post: people named in the caption are told (#3858).
    const mentioned = await resolveMentionable(channelId, ctx.userId, input.mentionUserIds ?? []);
    // Early and lock-free; the insert decides.
    await assertChatMediaRoom(ctx, input.bytes.byteLength);

    // The scan, on bytes nothing has re-encoded. What it establishes for an
    // audio container is in this module's header: not a known-malicious
    // payload, which is less than it sounds and is still the right gate.
    await scanOrRefuse(input.bytes, {
        component: 'channel-media',
        subjectId: channelId,
        exposure: 'private',
    });

    // NO metadata strip — nothing in this repo strips an audio container, and
    // the header says so rather than letting the image path imply coverage.
    return writePost(ctx, channelId, {
        bytes: input.bytes,
        mime: sniffed,
        body: caption,
        durationMs,
        authorTenantId,
        kind: input.kind,
        mentioned,
        idempotencyKey: input.idempotencyKey,
    });
}

/**
 * The channel's own refusals, through the ONE gate `channels.ts` owns.
 *
 * Read in its own short transaction so the storage write below is not holding
 * one: a write to object storage can take as long as the network does, and
 * holding a pool connection across it is how `PG_POOL_MAX` is exhausted by
 * something that is not a query.
 */
async function assertPostable(ctx: UserContext, channelId: string): Promise<void> {
    await runInUserContext(ctx, async (tx) => {
        const channel = await tx.channel.findUnique({
            where: { id: channelId },
            select: { id: true, archivedAt: true, slowModeSeconds: true },
        });
        if (!channel) throw codedNotFound('CHANNEL_NOT_FOUND', 'That channel does not exist.');
        if (channel.archivedAt) throw codedBadRequest('CHANNEL_ARCHIVED', 'That channel is closed.');
        await assertMayPost(tx, channelId, ctx.userId, channel.slowModeSeconds);
    });
}

/**
 * Store the bytes, then insert the post.
 *
 * The insert runs as the CALLER so `channel_post_insert`'s WITH CHECK enforces
 * the access rules — a privileged insert here would be the
 * `SECURITY DEFINER` trap P8.2 records, where the write crosses RLS on a role
 * attribute nobody declared.
 *
 * If the insert fails, the bytes are deleted again (`recordingChatMedia`), and
 * if THAT fails they sit unreferenced rather than a post existing with no media.
 * The other order — insert, then write — would leave a post whose attachment
 * 404s, which is visible to every reader instead of to nobody.
 */
async function writePost(
    ctx: UserContext,
    channelId: string,
    media: {
        bytes: Buffer;
        mime: string;
        body: string | null;
        durationMs: number | null;
        authorTenantId: string | null;
        kind?: 'POST' | 'QUESTION';
        mentioned: readonly string[];
        idempotencyKey?: string;
    },
): Promise<PostedMedia> {
    const id = randomUUID();
    const key = mediaKey(channelId, id, media.mime);
    const written = await getStorageProvider().write(key, media.bytes, {
        mimeType: media.mime,
        // Enforced AGAIN at the stream: `stripImageMetadata` returns a NEW
        // buffer, so the size checked at the door is not the size being stored.
        maxSizeBytes: media.mime.startsWith('audio/')
            ? VOICE_NOTE_MAX_BYTES
            : CHANNEL_PHOTO_MAX_BYTES,
    });

    // Already cleaned by `cleanCaption` at the entry points.
    const body = media.body;

    // Two sends with the same key that race past the replay check: the
    // loser's unique violation is answered with the winner's post, and its own
    // stored object is deleted.
    return withReplayOnRace(
        ctx.userId,
        media.idempotencyKey,
        mediaTarget(channelId),
        () => recordingChatMedia(ctx, key, () => runInUserContext(ctx, async (tx) => {
            await reserveChatMedia(tx, ctx.userId, written.sizeBytes);
            const post = await tx.channelPost.create({
                data: {
                    channelId,
                    authorUserId: ctx.userId,
                    body,
                    attachmentKey: key,
                    attachmentMime: media.mime,
                    attachmentBytes: written.sizeBytes,
                    attachmentSha256: written.sha256,
                    ...(media.kind ? { kind: media.kind } : {}),
                    ...(media.authorTenantId ? { authorTenantId: media.authorTenantId } : {}),
                    ...(media.durationMs !== null ? { attachmentDurationMs: media.durationMs } : {}),
                    ...(media.idempotencyKey ? { idempotencyKey: media.idempotencyKey } : {}),
                },
                select: { id: true, createdAt: true },
            });
            await recordMentions(tx, post.id, media.mentioned);
            queueChannelActivityNotify({
                channelId,
                postId: post.id,
                authorUserId: ctx.userId,
                mentionedUserIds: media.mentioned,
                parentAuthorUserId: null,
                occurredAt: post.createdAt,
            });
            return { postId: post.id, createdAt: post.createdAt };
        })),
        (r) => ({ postId: r.id, createdAt: r.createdAt }),
    );
}

/** A media post is always top-level in its channel. */
function mediaTarget(channelId: string): { channelId: string; parentPostId: null } {
    return { channelId, parentPostId: null };
}

/**
 * Serve a post's attachment — MEMBERSHIP, and the three removal columns.
 *
 * ## Why membership, when the POST is readable by any authenticated caller
 *
 * `channel_post_select` is deliberately public (P9.1: nobody joins a channel
 * they cannot look into first), so the row — including `attachmentKey` — is
 * readable by anybody signed in. The BYTES are narrower, and the reason is the
 * voice note rather than the photograph: a recording carries the speaker's
 * VOICE, which is a different class of personal data from their words, and
 * membership is the narrowest audience that still lets the feature work.
 *
 * The key being world-readable costs nothing, because it authenticates
 * nothing — this function is the authority, not possession of the string.
 *
 * ## A removed post serves NOTHING
 *
 * All three removal columns are checked, because they mean three different
 * things and any of them should stop the bytes: `deletedAt` is the author's
 * retraction, `removedByModerationAt` a moderator's decision, `autoHiddenAt`
 * P9.3d's threshold. The row-level check is belt and braces — the code that
 * removes a post also clears the key — but a clearing that fails leaves the
 * key in place, and then this is the only thing between a removed recording
 * and anybody who still has its post id.
 */
export async function readChannelAttachment(
    ctx: UserContext,
    postId: string,
): Promise<StoredAttachment> {
    const post = await runInUserContext(ctx, async (tx) => {
        const row = await tx.channelPost.findUnique({
            where: { id: postId },
            select: {
                channelId: true,
                attachmentKey: true,
                attachmentMime: true,
                attachmentSha256: true,
                attachmentBytes: true,
                deletedAt: true,
                removedByModerationAt: true,
                autoHiddenAt: true,
            },
        });
        if (!row) return null;
        if (row.deletedAt || row.removedByModerationAt || row.autoHiddenAt) return null;
        if (!row.attachmentKey || !row.attachmentMime) return null;

        // The membership read, in the SAME user context — the only row
        // `channel_membership_select` admits is the caller's own, which is
        // exactly the one being asked about.
        const membership = await tx.channelMembership.findUnique({
            where: { channelId_userId: { channelId: row.channelId, userId: ctx.userId } },
            select: { bannedAt: true },
        });
        if (!membership || membership.bannedAt != null) {
            // The SAME not-found a missing post gives. A distinct refusal would
            // tell a non-member that a post with that id exists and carries
            // media, which is more than the feature needs to say.
            //
            // A BANNED member is refused too. The row survives a ban so that a
            // rejoin cannot escape it, which means "a membership row exists"
            // is not "a member": `bannedAt` was selected here and then never
            // read, so a banned person kept fetching every recording and photo
            // in the channel they were removed from.
            return null;
        }
        return row;
    });
    if (!post || !post.attachmentKey || !post.attachmentMime) notThere();

    return storedAttachment(post.attachmentKey, post.attachmentMime, post.attachmentSha256, post.attachmentBytes);
}

/**
 * A stored attachment the caller has been ADMITTED to — the bytes are not yet
 * open. `open(range?)` reads them, whole or one inclusive byte range, so the
 * route can answer a `Range` request (a 206) or a HEAD without reading what it
 * will not send. Shared with the DM photo read.
 */
export interface StoredAttachment {
    readonly mime: string;
    readonly sha256: string | null;
    readonly sizeBytes: number;
    readonly open: (range?: ByteRange) => Readable;
}

/**
 * Build a {@link StoredAttachment} for a key the caller may read. The size is
 * the one recorded at upload; only a row from before that column was written
 * asks storage. `readStream` is synchronous and lazy, so a key that no longer
 * exists surfaces as a stream error rather than a rejected promise here.
 */
export async function storedAttachment(
    key: string,
    mime: string,
    sha256: string | null,
    recordedBytes: number | null,
): Promise<StoredAttachment> {
    const provider = getStorageProvider();
    const sizeBytes = recordedBytes ?? (await provider.head(key)).sizeBytes;
    return { mime, sha256, sizeBytes, open: (range) => provider.readStream(key, range) };
}
