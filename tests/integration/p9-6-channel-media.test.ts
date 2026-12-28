/**
 * P9.6 — channel voice notes and photographs (#2940).
 *
 * The properties this file exists for, each with the reason it can fail:
 *
 *   · a NON-MEMBER cannot post media and cannot FETCH it, and the two are
 *     different refusals in different places — the post is gated by the
 *     channel's own posting rule, the bytes by a membership read in the egress
 *     usecase. A test that only checked posting would miss that `channel_post_
 *     select` is PUBLIC, so a non-member can see the row and its key;
 *   · a REMOVED post serves nothing, for all three removal columns, because
 *     they mean three different things and any of them must stop the bytes;
 *   · the byte ceiling is the enforceable cap and the DECLARED duration is
 *     validated but never trusted — asserted as two separate refusals, since
 *     conflating them is exactly what #2940 warns about;
 *   · a photograph is STRIPPED and a voice note is NOT, which is a limitation
 *     rather than an oversight and is asserted so nobody "fixes" the test
 *     instead of the gap (#3044).
 *
 * Every refusal is paired with the same call by somebody entitled to make it.
 * P8.1 is why that is a rule here: three refusal cases passed there while
 * nothing could insert at all.
 */
import { randomUUID } from 'crypto';

import sharp from 'sharp';

import { prisma } from '@/lib/prisma';
import { getStorageProvider } from '@/lib/storage';
import {
    postChannelPhoto,
    postChannelVoiceNote,
    readChannelAttachment,
    VOICE_NOTE_MAX_BYTES,
    VOICE_NOTE_MAX_MS,
} from '@/app-layer/usecases/channel-media';
import { VOICE_WAV_RATE, writeVoiceWav } from '@/lib/channels/voice-note-wav';
import { joinChannel, readChannelFeed } from '@/app-layer/usecases/channels';
import type { UserContext } from '@/app-layer/types';

import { wav as pcmWav } from '../helpers/speech-sound';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = randomUUID().slice(0, 8);
const MEMBER = `u-p96-member-${TAG}`;
const OUTSIDER = `u-p96-outsider-${TAG}`;
const KEY = `crop:p96-${TAG}`;

let channelId = '';

function ctxFor(userId: string): UserContext {
    return { requestId: `req-${randomUUID()}`, userId, email: `${userId}@example.test` };
}

/** A real JPEG carrying EXIF, so the stripping assertion has something to remove. */
async function jpegWithExif(): Promise<Buffer> {
    return sharp({
        create: { width: 48, height: 32, channels: 3, background: { r: 20, g: 110, b: 60 } },
    })
        .withMetadata({ exif: { IFD0: { Copyright: 'Rodna Pamet', Software: 'p96-fixture' } } })
        .jpeg()
        .toBuffer();
}

/**
 * A TWO-FRAME animated WebP carrying EXIF — P11.9.
 *
 * `join: { animated: true }` is what makes `metadata().pages` report 2 on
 * sharp 0.35; the EXIF is written onto the animation, so a pass-through would
 * store it. `Software` is asserted absent from what is stored by the caller.
 */
async function animatedWebpWithExif(): Promise<Buffer> {
    const frame = (r: number) => sharp({
        create: { width: 16, height: 16, channels: 3, background: { r, g: 90, b: 40 } },
    }).png().toBuffer();
    return sharp([await frame(10), await frame(200)], { join: { animated: true } })
        .withMetadata({ exif: { IFD0: { Software: 'p119-animated-fixture' } } })
        .webp()
        .toBuffer();
}

/**
 * A minimal m4a — `ftyp` with the `M4A ` brand, which is what the sniffer
 * keys on.
 *
 * Hand-built rather than encoded: the module under test is a magic-number
 * check and a byte counter, so a real AAC stream would add a dependency and
 * assert nothing extra. The brand is the part that decides, and a fixture that
 * carried `mp42` instead would be REFUSED — which is its own case below.
 */
function m4a(payloadBytes = 2048, brand = 'M4A '): Buffer {
    const head = Buffer.alloc(12);
    head.writeUInt32BE(payloadBytes + 12, 0);
    head.write('ftyp', 4, 'latin1');
    head.write(brand, 8, 'latin1');
    // Deterministic filler: a pattern rather than zeros, so a storage layer
    // that silently truncated a run of nulls would be visible in the digest.
    const body = Buffer.alloc(payloadBytes);
    for (let i = 0; i < payloadBytes; i++) body[i] = (i * 31) % 251;
    return Buffer.concat([head, body]);
}

/**
 * An m4a carrying a LOCATION atom — #3044's subject.
 *
 * Built by splicing `©xyz` and an ISO-6709 string into the payload of an
 * otherwise-valid file, which is where a recorder that wrote one would put it
 * (inside `moov`/`udta`). The scan is a byte-level marker check rather than a
 * parser, so a spliced atom is exactly as visible to it as a real one — and if
 * the check ever becomes a parser, THIS fixture is the one that has to become
 * a real container.
 */
function m4aWithLocation(): Buffer {
    const base = m4a(2048);
    const atom = Buffer.from('\u00a9xyz+42.6977+023.3219/', 'latin1');
    return Buffer.concat([base.subarray(0, 64), atom, base.subarray(64)]);
}

describeFn('P9.6 — channel media (#2940)', () => {
    beforeAll(async () => {
        await prisma.$connect();
        const c = await prisma.channel.create({
            data: { key: KEY, nameBg: 'Медия', nameEn: 'Media', kind: 'CROP' },
            select: { id: true },
        });
        channelId = c.id;
        await joinChannel(ctxFor(MEMBER), channelId);
    }, 120_000);

    afterAll(async () => {
        const posts = await prisma.channelPost.findMany({
            where: { channelId },
            select: { attachmentKey: true },
        });
        for (const p of posts) {
            if (p.attachmentKey) {
                await getStorageProvider().delete(p.attachmentKey).catch(() => undefined);
            }
        }
        await prisma.channelPost.deleteMany({ where: { channelId } });
        await prisma.channelMembership.deleteMany({ where: { channelId } });
        await prisma.channel.delete({ where: { id: channelId } }).catch(() => undefined);
        await prisma.$disconnect();
    }, 60_000);

    describe('§1 the happy paths, so the refusals below mean something', () => {
        it('a member posts a photograph with no caption, and the feed shows it', async () => {
            const original = await jpegWithExif();
            // The CONTROL for the stripping assertion: the input must actually
            // carry metadata, or "none afterwards" is true of a fixture that
            // never had any.
            expect((await sharp(original).metadata()).exif).toBeDefined();

            const posted = await postChannelPhoto(ctxFor(MEMBER), channelId, { bytes: original });

            const row = await prisma.channelPost.findUniqueOrThrow({
                where: { id: posted.postId },
                select: {
                    body: true,
                    attachmentKey: true,
                    attachmentMime: true,
                    attachmentBytes: true,
                    attachmentSha256: true,
                    attachmentDurationMs: true,
                },
            });
            // A photograph alone is a complete post — the whole reason `body`
            // became nullable.
            expect(row.body).toBeNull();
            expect(row.attachmentMime).toBe('image/jpeg');
            expect(row.attachmentKey).toMatch(/^channel\//);
            expect(row.attachmentBytes).toBeGreaterThan(0);
            expect(row.attachmentSha256).toMatch(/^[0-9a-f]{64}$/);
            // Audio only, enforced by a CHECK constraint as well as here.
            expect(row.attachmentDurationMs).toBeNull();

            const feed = await readChannelFeed(ctxFor(MEMBER), channelId, {});
            const mine = feed.posts.find((p) => p.id === posted.postId);
            expect(mine?.attachment).toMatchObject({ mime: 'image/jpeg', durationMs: null });
            // The view keeps `body` a string for every client.
            expect(mine?.body).toBe('');
            expect(mine?.deleted).toBe(false);
        }, 60_000);

        it('#3857 — is posted as a question and as a farm, like a text post; never as a farm one is not in', async () => {
            const farm = await prisma.tenant.create({
                data: { slug: `p96-${TAG}`, name: 'Ферма Снимка' },
                select: { id: true, slug: true },
            });
            await prisma.user.create({ data: { id: MEMBER, email: `${MEMBER}@example.test` } });
            try {
                await prisma.tenantMembership.create({
                    data: { tenantId: farm.id, userId: MEMBER, role: 'EDITOR', status: 'ACTIVE' },
                });
                const posted = await postChannelPhoto(ctxFor(MEMBER), channelId, {
                    bytes: await jpegWithExif(), body: 'Каква е тази болест?', kind: 'QUESTION', tenantSlug: farm.slug,
                });
                const voice = await postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                    bytes: m4a(), durationMs: 1000, kind: 'QUESTION', tenantSlug: farm.slug,
                });
                const feed = await readChannelFeed(ctxFor(MEMBER), channelId, {});
                for (const id of [posted.postId, voice.postId]) {
                    expect(feed.posts.find((p) => p.id === id)).toMatchObject({
                        kind: 'QUESTION', author: { farmName: 'Ферма Снимка' },
                    });
                }

                // Without them, as an installed phone app sends it.
                const plain = await postChannelPhoto(ctxFor(MEMBER), channelId, { bytes: await jpegWithExif() });
                expect(await prisma.channelPost.findUniqueOrThrow({
                    where: { id: plain.postId }, select: { kind: true, authorTenantId: true },
                })).toEqual({ kind: 'POST', authorTenantId: null });

                await prisma.tenantMembership.updateMany({ where: { tenantId: farm.id }, data: { status: 'DEACTIVATED' } });
                const before = await prisma.channelPost.count({ where: { channelId } });
                await expect(postChannelPhoto(ctxFor(MEMBER), channelId, {
                    bytes: await jpegWithExif(), tenantSlug: farm.slug,
                })).rejects.toMatchObject({ code: 'NOT_A_MEMBER_OF_THAT_FARM' });
                expect(await prisma.channelPost.count({ where: { channelId } })).toBe(before);
            } finally {
                await prisma.channelPost.deleteMany({ where: { authorTenantId: farm.id } });
                await prisma.tenantMembership.deleteMany({ where: { tenantId: farm.id } });
                await prisma.user.delete({ where: { id: MEMBER } });
                await prisma.tenant.delete({ where: { id: farm.id } });
            }
        }, 60_000);

        it('#3209 — the caption is sanitised like a post body, and an over-long one is refused before any work', async () => {
            const posted = await postChannelPhoto(ctxFor(MEMBER), channelId, {
                bytes: await jpegWithExif(),
                body: '  <b>Нивата</b> днес<script>alert(1)</script>  ',
            });
            const row = await prisma.channelPost.findUniqueOrThrow({ where: { id: posted.postId }, select: { body: true } });
            expect(row.body).toBe('Нивата днес');

            const before = await prisma.channelPost.count({ where: { channelId } });
            await expect(postChannelPhoto(ctxFor(MEMBER), channelId, {
                bytes: await jpegWithExif(),
                body: 'а'.repeat(4001),
            })).rejects.toMatchObject({ code: 'CHANNEL_POST_TOO_LONG' });
            expect(await prisma.channelPost.count({ where: { channelId } })).toBe(before);
        }, 60_000);

        it('the stored photograph has NO metadata — the strip ran', async () => {
            const original = await jpegWithExif();
            const posted = await postChannelPhoto(ctxFor(MEMBER), channelId, { bytes: original });
            const out = await readChannelAttachment(ctxFor(MEMBER), posted.postId);

            const chunks: Buffer[] = [];
            for await (const c of out.open()) chunks.push(Buffer.from(c));
            const served = Buffer.concat(chunks);

            expect(out.mime).toBe('image/jpeg');
            expect((await sharp(served).metadata()).exif).toBeUndefined();
        }, 60_000);

        it('fits a large photograph inside 2048 px, and never enlarges a small one', async () => {
            const large = await sharp({
                create: { width: 3000, height: 4000, channels: 3, background: { r: 10, g: 120, b: 40 } },
            }).jpeg().toBuffer();
            const dims = async (bytes: Buffer) => {
                const posted = await postChannelPhoto(ctxFor(MEMBER), channelId, { bytes });
                const out = await readChannelAttachment(ctxFor(MEMBER), posted.postId);
                const chunks: Buffer[] = [];
                for await (const c of out.open()) chunks.push(Buffer.from(c));
                const { width, height } = await sharp(Buffer.concat(chunks)).metadata();
                return { width, height };
            };
            expect(await dims(large)).toEqual({ width: 1536, height: 2048 });
            const small = await jpegWithExif();
            const { width, height } = await sharp(small).metadata();
            expect(await dims(small)).toEqual({ width, height });
        }, 60_000);

        it('P11.9 — an ANIMATED photograph is refused rather than stored with its metadata', async () => {
            const animated = await animatedWebpWithExif();
            // The positive control on the fixture: it IS multi-page and it DOES
            // carry the tag, so the refusal is about the frames, not a bad file.
            expect((await sharp(animated).metadata()).pages).toBe(2);
            expect(animated.includes(Buffer.from('p119-animated-fixture'))).toBe(true);

            const before = await prisma.channelPost.count({ where: { channelId } });
            await expect(postChannelPhoto(ctxFor(MEMBER), channelId, { bytes: animated }))
                .rejects.toMatchObject({ code: 'IMAGE_ANIMATED_NOT_ALLOWED' });
            expect(await prisma.channelPost.count({ where: { channelId } })).toBe(before);
        });

        it('a member posts a voice note with a caption, and the duration is stored', async () => {
            const posted = await postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                bytes: m4a(),
                durationMs: 42_000,
                body: '  Чуйте това  ',
            });
            const row = await prisma.channelPost.findUniqueOrThrow({
                where: { id: posted.postId },
                select: { body: true, attachmentMime: true, attachmentDurationMs: true },
            });
            expect(row.attachmentMime).toBe('audio/mp4');
            expect(row.attachmentDurationMs).toBe(42_000);
            // Trimmed, like every other stored caption in the product.
            expect(row.body).toBe('Чуйте това');
        }, 60_000);

        it('a voice note is NOT stripped, and that is the known gap (#3044)', async () => {
            /*
             * Asserted so the limitation is visible in a test rather than only
             * in a docblock. `stripImageMetadata` handles images and
             * `stripPdfMetadata` PDFs; neither touches an audio container, so
             * the stored bytes are byte-identical to what arrived.
             *
             * If somebody adds audio stripping, THIS test fails — which is the
             * right failure: it says the gap closed and the claim in
             * `channel-media.ts` needs deleting.
             */
            const original = m4a(4096);
            const posted = await postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                bytes: original,
                durationMs: 1_000,
            });
            const out = await readChannelAttachment(ctxFor(MEMBER), posted.postId);
            const chunks: Buffer[] = [];
            for await (const c of out.open()) chunks.push(Buffer.from(c));
            expect(Buffer.concat(chunks).equals(original)).toBe(true);
        }, 60_000);
    });

    describe('§2 the duration is validated and the BYTES are the cap', () => {
        it('refuses a recording over two minutes by its DECLARED length', async () => {
            await expect(
                postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                    bytes: m4a(),
                    durationMs: VOICE_NOTE_MAX_MS + 1,
                }),
            ).rejects.toMatchObject({ code: 'VOICE_NOTE_TOO_LONG' });
        }, 60_000);

        it('refuses a missing or nonsensical duration', async () => {
            for (const durationMs of [0, -1, 1.5]) {
                await expect(
                    postChannelVoiceNote(ctxFor(MEMBER), channelId, { bytes: m4a(), durationMs }),
                ).rejects.toMatchObject({ code: 'VOICE_NOTE_DURATION_REQUIRED' });
            }
        }, 60_000);

        it('refuses bytes over the ceiling EVEN with an honest duration — the cap', async () => {
            /*
             * The two refusals are separate on purpose. A caller can declare a
             * truthful 30 seconds and still exceed the ceiling by encoding at
             * 320 kbps stereo; the ceiling is what bounds storage, and the
             * duration is what bounds the scrubber. #2940 asks which is
             * authoritative, and this is that answer as an assertion.
             */
            await expect(
                postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                    bytes: m4a(VOICE_NOTE_MAX_BYTES + 1),
                    durationMs: 30_000,
                }),
            ).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });
        }, 120_000);

        it('refuses an mp4 whose brand is not an audio one', async () => {
            // `mp42` is the generic brand a VIDEO file carries, and the sniffer
            // refuses to call it audio because separating them needs a parser.
            await expect(
                postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                    bytes: m4a(1024, 'mp42'),
                    durationMs: 5_000,
                }),
            ).rejects.toMatchObject({ code: 'FILE_TYPE_NOT_ALLOWED' });
        }, 60_000);

        it('refuses a photograph sent down the voice path, and vice versa', async () => {
            const jpeg = await jpegWithExif();
            await expect(
                postChannelVoiceNote(ctxFor(MEMBER), channelId, { bytes: jpeg, durationMs: 1_000 }),
            ).rejects.toMatchObject({ code: 'FILE_TYPE_NOT_ALLOWED' });
            await expect(
                postChannelPhoto(ctxFor(MEMBER), channelId, { bytes: m4a() }),
            ).rejects.toMatchObject({ code: 'FILE_TYPE_NOT_ALLOWED' });
        }, 60_000);
    });

    describe('§2b the file the website writes (#3857)', () => {
        const web = (seconds: number) => Buffer.from(writeVoiceWav(new Float32Array(seconds * VOICE_WAV_RATE).fill(0.1)));

        it('a full two minutes fits, is stored as sent, and its length is COUNTED, not claimed', async () => {
            const bytes = web(120);
            expect(bytes.byteLength).toBeLessThan(VOICE_NOTE_MAX_BYTES);
            const posted = await postChannelVoiceNote(ctxFor(MEMBER), channelId, { bytes, durationMs: 1_000 });
            const row = await prisma.channelPost.findUniqueOrThrow({
                where: { id: posted.postId },
                select: { attachmentMime: true, attachmentDurationMs: true, attachmentKey: true },
            });
            expect(row).toMatchObject({ attachmentMime: 'audio/wav', attachmentDurationMs: VOICE_NOTE_MAX_MS });
            expect(row.attachmentKey).toMatch(/\.wav$/);

            const out = await readChannelAttachment(ctxFor(MEMBER), posted.postId);
            expect(out.mime).toBe('audio/wav');
            const chunks: Buffer[] = [];
            for await (const c of out.open()) chunks.push(Buffer.from(c));
            expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
        }, 60_000);

        it('a longer one is refused by its own length, whatever it claims', async () => {
            const bytes = web(120);
            const longer = Buffer.concat([bytes, Buffer.alloc(VOICE_WAV_RATE, 0xff)]);
            longer.writeUInt32LE(longer.length - 8, 4);
            longer.writeUInt32LE(longer.length - 58, 46);
            longer.writeUInt32LE(longer.length - 58, 54);
            await expect(postChannelVoiceNote(ctxFor(MEMBER), channelId, { bytes: longer, durationMs: 1_000 }))
                .rejects.toMatchObject({ code: 'VOICE_NOTE_TOO_LONG' });
        }, 60_000);

        it('sound that happens to spell a place marker is not refused', async () => {
            const bytes = web(1);
            bytes.write('loci', 500, 'latin1');
            await expect(postChannelVoiceNote(ctxFor(MEMBER), channelId, { bytes, durationMs: 1_000 }))
                .resolves.toMatchObject({ postId: expect.any(String) });
        }, 60_000);

        it('any other WAV, and a browser\'s WebM, stay refused', async () => {
            const comment = Buffer.concat([web(1), Buffer.from('LIST\x04\0\0\0INFO', 'latin1')]);
            const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('webm A_OPUS'), Buffer.alloc(400)]);
            for (const bytes of [comment, pcmWav(1), webm]) {
                await expect(postChannelVoiceNote(ctxFor(MEMBER), channelId, { bytes, durationMs: 1_000 }))
                    .rejects.toMatchObject({ code: 'FILE_TYPE_NOT_ALLOWED' });
            }
        }, 60_000);
    });

    describe('§2a a recording carrying its LOCATION is refused (#3044)', () => {
        it('refuses an m4a with a ©xyz atom', async () => {
            await expect(
                postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                    bytes: m4aWithLocation(),
                    durationMs: 5_000,
                }),
            ).rejects.toMatchObject({ code: 'VOICE_NOTE_HAS_LOCATION' });
        }, 60_000);

        it('accepts the SAME recording without the atom — the control', async () => {
            /*
             * Without this, the refusal above passes for a fixture that was
             * never acceptable: `m4aWithLocation` splices bytes into a valid
             * file, and a splice that broke the container would be refused as
             * the wrong TYPE while reading as a privacy pass.
             */
            await expect(
                postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                    bytes: m4a(2048),
                    durationMs: 5_000,
                }),
            ).resolves.toMatchObject({ postId: expect.any(String) });
        }, 60_000);

        it('does NOT refuse an encoder tag — the rule is location, not metadata', async () => {
            /*
             * `©too` names a device model and a future recorder may write one
             * legitimately. Refusing it would reject honest recordings for no
             * privacy gain, and a control that fires on honest input is one
             * somebody switches off. Asserted so a later widening to "any
             * metadata" has to argue with a test rather than a comment.
             */
            const base = m4a(2048);
            const tag = Buffer.from('\u00a9tooCore Audio', 'latin1');
            const withTag = Buffer.concat([base.subarray(0, 64), tag, base.subarray(64)]);
            await expect(
                postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                    bytes: withTag,
                    durationMs: 5_000,
                }),
            ).resolves.toMatchObject({ postId: expect.any(String) });
        }, 60_000);

        it('a PHOTOGRAPH carrying the marker is ACCEPTED — the rule is audio-only', async () => {
            /*
             * A VALID JPEG whose bytes genuinely contain `©xyz`, placed there
             * through EXIF rather than by splicing — my first version spliced
             * the atom into the file and asserted "rejected, but not with the
             * location code", which PASSED for the wrong reason: the splice
             * survives the magic-number check, so the refusal came from libvips
             * choking on a corrupt JPEG. An assertion satisfied by an
             * incidental decoder error says nothing about the rule.
             *
             * The property is that the photo path strips metadata rather than
             * refusing it — re-encoding an image is a solved operation that
             * preserves what the user wanted, while re-encoding audio to drop a
             * tag is a transcode. So this must be ACCEPTED and come back
             * stripped, and if the audio rule ever reached images this case
             * fails with `VOICE_NOTE_HAS_LOCATION`.
             */
            /*
             * `loci` rather than `©xyz`, and the fixture control is why: sharp
             * writes EXIF through exiv2, which TRANSLITERATES U+00A9 to the
             * three characters `(C)`. My first version asserted the bytes
             * contained `©xyz` and the control failed on a buffer holding
             * `(C)xyz` — a fixture that did not carry what the test claimed,
             * caught by the one assertion whose job is to say so.
             *
             * `loci` is the 3GPP location box name, pure ASCII, and is in the
             * same marker list — so it tests the same property with a string
             * the writer cannot rewrite.
             */
            const located = await sharp({
                create: { width: 48, height: 32, channels: 3, background: { r: 9, g: 9, b: 9 } },
            })
                .withMetadata({ exif: { IFD0: { Copyright: 'loci+42.6977+023.3219/' } } })
                .jpeg()
                .toBuffer();
            // The control for the fixture: the marker must actually be in the
            // bytes, or "accepted" is true of a photograph that never carried
            // it.
            expect(located.toString('latin1')).toContain('loci');

            const posted = await postChannelPhoto(ctxFor(MEMBER), channelId, { bytes: located });
            const out = await readChannelAttachment(ctxFor(MEMBER), posted.postId);
            const chunks: Buffer[] = [];
            for await (const c of out.open()) chunks.push(Buffer.from(c));
            const served = Buffer.concat(chunks);

            // Accepted AND stripped — the marker is gone because the EXIF is.
            expect((await sharp(served).metadata()).exif).toBeUndefined();
            expect(served.toString('latin1')).not.toContain('loci');
        }, 60_000);
    });

    describe('§3 membership — posting AND fetching, which are different gates', () => {
        it('an outsider cannot post media', async () => {
            await expect(
                postChannelPhoto(ctxFor(OUTSIDER), channelId, { bytes: await jpegWithExif() }),
            ).rejects.toMatchObject({ code: 'CHANNEL_NOT_A_MEMBER' });
        }, 60_000);

        it('an outsider CAN see the post and CANNOT fetch its bytes', async () => {
            const posted = await postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                bytes: m4a(),
                durationMs: 3_000,
            });

            /*
             * Both halves matter. `channel_post_select` is public by design, so
             * the outsider genuinely sees the post — asserting only the refusal
             * would pass just as well if the whole channel were invisible to
             * them, which is a different feature.
             */
            const feed = await readChannelFeed(ctxFor(OUTSIDER), channelId, {});
            expect(feed.posts.some((p) => p.id === posted.postId)).toBe(true);

            await expect(
                readChannelAttachment(ctxFor(OUTSIDER), posted.postId),
            ).rejects.toMatchObject({ code: 'CHANNEL_POST_NOT_FOUND' });

            // The member can — the positive the refusal rests on.
            await expect(
                readChannelAttachment(ctxFor(MEMBER), posted.postId),
            ).resolves.toMatchObject({ mime: 'audio/mp4' });
        }, 60_000);
    });

    describe('§4 a removed post serves NOTHING, for all three columns', () => {
        it.each(['deletedAt', 'removedByModerationAt', 'autoHiddenAt'] as const)(
            '%s stops the bytes',
            async (column) => {
                const posted = await postChannelPhoto(ctxFor(MEMBER), channelId, {
                    bytes: await jpegWithExif(),
                });
                // Readable first, so the refusal below is caused by the column
                // rather than by a post that never served anything.
                await expect(
                    readChannelAttachment(ctxFor(MEMBER), posted.postId),
                ).resolves.toMatchObject({ mime: 'image/jpeg' });

                await prisma.channelPost.update({
                    where: { id: posted.postId },
                    data: { [column]: new Date() },
                });

                await expect(
                    readChannelAttachment(ctxFor(MEMBER), posted.postId),
                ).rejects.toMatchObject({ code: 'CHANNEL_POST_NOT_FOUND' });

                // And the view drops the attachment, which is the second layer:
                // a removed post must not advertise what it held.
                const feed = await readChannelFeed(ctxFor(MEMBER), channelId, {});
                const hidden = feed.posts.find((p) => p.id === posted.postId);
                if (hidden) {
                    expect(hidden.attachment).toBeNull();
                    expect(hidden.body).toBe('');
                    expect(hidden.deleted).toBe(true);
                }
            },
            120_000,
        );
    });
    describe('#3195 — a retried media post is published once', () => {
        it('the same Idempotency-Key returns the first photo post, and writes no second row', async () => {
            const key = `idem-photo-${TAG}`;
            const first = await postChannelPhoto(ctxFor(MEMBER), channelId, {
                bytes: await jpegWithExif(),
                body: 'веднъж',
                idempotencyKey: key,
            });
            const again = await postChannelPhoto(ctxFor(MEMBER), channelId, {
                bytes: await jpegWithExif(),
                body: 'веднъж',
                idempotencyKey: key,
            });
            expect(again.postId).toBe(first.postId);
            expect(
                await prisma.channelPost.count({
                    where: { channelId, authorUserId: MEMBER, idempotencyKey: key },
                }),
            ).toBe(1);
        }, 60_000);

        it('a voice note replays the same way', async () => {
            const key = `idem-voice-${TAG}`;
            const first = await postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                bytes: m4a(),
                durationMs: 4_000,
                idempotencyKey: key,
            });
            const again = await postChannelVoiceNote(ctxFor(MEMBER), channelId, {
                bytes: m4a(),
                durationMs: 4_000,
                idempotencyKey: key,
            });
            expect(again.postId).toBe(first.postId);
        }, 60_000);

        it('a keyed retry inside slow mode returns the first post instead of a slow-mode refusal', async () => {
            const slow = await prisma.channel.create({
                data: { key: `crop:p96s-${TAG}`, nameBg: 'Бавен', nameEn: 'Slow', kind: 'CROP', slowModeSeconds: 600 },
                select: { id: true },
            });
            try {
                await joinChannel(ctxFor(MEMBER), slow.id);
                const key = `idem-slow-${TAG}`;
                const first = await postChannelPhoto(ctxFor(MEMBER), slow.id, { bytes: await jpegWithExif(), idempotencyKey: key });
                const retry = await postChannelPhoto(ctxFor(MEMBER), slow.id, { bytes: await jpegWithExif(), idempotencyKey: key });
                expect(retry.postId).toBe(first.postId);
                // Control: a NEW post in the same window is still slowed, so the
                // retry above was answered by the replay, not by an idle limiter.
                await expect(
                    postChannelPhoto(ctxFor(MEMBER), slow.id, { bytes: await jpegWithExif(), idempotencyKey: `${key}-new` }),
                ).rejects.toMatchObject({ code: 'CHANNEL_SLOW_MODE' });
            } finally {
                const rows = await prisma.channelPost.findMany({ where: { channelId: slow.id }, select: { attachmentKey: true } });
                for (const r of rows) if (r.attachmentKey) await getStorageProvider().delete(r.attachmentKey).catch(() => undefined);
                await prisma.channelPost.deleteMany({ where: { channelId: slow.id } });
                await prisma.channelMembership.deleteMany({ where: { channelId: slow.id } });
                await prisma.channel.delete({ where: { id: slow.id } }).catch(() => undefined);
            }
        }, 60_000);

        it('control: two posts with NO key are two posts', async () => {
            const a = await postChannelPhoto(ctxFor(MEMBER), channelId, { bytes: await jpegWithExif() });
            const b = await postChannelPhoto(ctxFor(MEMBER), channelId, { bytes: await jpegWithExif() });
            expect(a.postId).not.toBe(b.postId);
        }, 60_000);

        it('a key already used for a text post in ANOTHER thread is refused, not answered with that post', async () => {
            const key = `idem-reused-${TAG}`;
            await postChannelPhoto(ctxFor(MEMBER), channelId, { bytes: await jpegWithExif(), idempotencyKey: key });
            const other = await prisma.channel.create({
                data: { key: `crop:p96b-${TAG}`, nameBg: 'Друг', nameEn: 'Other', kind: 'CROP' },
                select: { id: true },
            });
            try {
                await joinChannel(ctxFor(MEMBER), other.id);
                await expect(
                    postChannelPhoto(ctxFor(MEMBER), other.id, { bytes: await jpegWithExif(), idempotencyKey: key }),
                ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
            } finally {
                await prisma.channelMembership.deleteMany({ where: { channelId: other.id } });
                await prisma.channel.delete({ where: { id: other.id } }).catch(() => undefined);
            }
        }, 60_000);
    });
});
