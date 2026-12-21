/**
 * P11.9 — a MULTI-PAGE image, and the two answers `stripImageMetadata` gives.
 *
 * The helper passes a multi-page image through UNSTRIPPED by default, because
 * on a record surface re-encoding it as one frame would silently drop every
 * other frame. Its docblock said a multi-page fixture could not be built on
 * this sharp, which left that branch unexecuted; sharp 0.35's
 * `join: { animated: true }` builds one, so both branches run here:
 *
 *   - the default still passes through, with the EXIF intact — asserted, so
 *     nobody reads "pass-through" as "stripped";
 *   - `refuseMultiPage: true` refuses with `IMAGE_ANIMATED_NOT_ALLOWED`, which
 *     is what the conversation and channel photo paths now ask for.
 */
import sharp from 'sharp';

import { stripImageMetadata } from '@/lib/images/strip-metadata';

const TAG = 'p119-multipage-fixture';

async function animatedWebpWithExif(): Promise<Buffer> {
    const frame = (r: number) => sharp({
        create: { width: 16, height: 16, channels: 3, background: { r, g: 80, b: 30 } },
    }).png().toBuffer();
    return sharp([await frame(10), await frame(220)], { join: { animated: true } })
        .withMetadata({ exif: { IFD0: { Software: TAG } } })
        .webp()
        .toBuffer();
}

describe('stripImageMetadata — multi-page images (P11.9)', () => {
    it('the fixture is genuinely two pages and carries the tag — the positive control', async () => {
        const bytes = await animatedWebpWithExif();
        expect((await sharp(bytes).metadata()).pages).toBe(2);
        expect(bytes.includes(Buffer.from(TAG))).toBe(true);
    });

    it('by DEFAULT passes the bytes through unstripped — the record-surface trade, stated', async () => {
        const bytes = await animatedWebpWithExif();
        const out = await stripImageMetadata(bytes, 'image/webp', { component: 'test' });
        expect(out.stripped).toBe(false);
        expect(out.bytes.includes(Buffer.from(TAG))).toBe(true);
    });

    it('with refuseMultiPage, REFUSES it with its own code rather than IMAGE_UNREADABLE', async () => {
        const bytes = await animatedWebpWithExif();
        await expect(
            stripImageMetadata(bytes, 'image/webp', { component: 'test', refuseMultiPage: true }),
        ).rejects.toMatchObject({ code: 'IMAGE_ANIMATED_NOT_ALLOWED', status: 400 });
    });

    it('with refuseMultiPage, a STILL image is stripped as before — the control', async () => {
        const still = await sharp({
            create: { width: 16, height: 16, channels: 3, background: { r: 1, g: 2, b: 3 } },
        }).withMetadata({ exif: { IFD0: { Software: TAG } } }).webp().toBuffer();
        const out = await stripImageMetadata(still, 'image/webp', { component: 'test', refuseMultiPage: true });
        expect(out.stripped).toBe(true);
        expect(out.bytes.includes(Buffer.from(TAG))).toBe(false);
    });
});
