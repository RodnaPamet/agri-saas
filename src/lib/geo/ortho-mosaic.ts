/**
 * One orthophoto tile out of several flight years — agrent-ios #845.
 *
 * МЗХ flies the country in parts, a part a year, and serves each year as its
 * own layer. Where a tile straddles two parts, one year's image is a photo on
 * one side and opaque WHITE on the other, and that image was served as the
 * photo. Measured 2026-12-21 on the tiles around one farm: part or nearly all
 * white were 6 of 15 at z10, 4 of 19 at z11, 1 of 23 at z12 and none of 121 at
 * z13–18, which is why it was only ever seen on a zoomed-out map.
 *
 * Asking the source for all years in one `GetMap` does not help: each layer
 * paints its white over the one below (measured the same day). So the empty
 * part is found in the pixels and filled from the next year.
 */
import sharp from 'sharp';

const SIZE = 256;
const PIXELS = SIZE * SIZE;
/** No-data is flat 255; at its rim JPEG mixes the photo into it. */
const WHITE = 236;
/** Fewer empty pixels than this (0.1 % of the tile) is not worth a request. */
const MIN_EMPTY = 64;
/**
 * How far past the empty part a pixel may still be spoilt: the 16 px JPEG
 * chroma block the edge lies in bleeds the white into the photo.
 */
const HALO = 16;

/**
 * What is drawn where no year has a photo (over the border, the sea): the
 * phone's own colour for a tile without one, `Palette.Map.ground`.
 */
export const ORTHO_GROUND_RGB = [0x6e, 0x6a, 0x52] as const;

const PHOTO = 0;
/** Next to the empty part: a clean pixel of another year is preferred. */
const EDGE = 1;
const EMPTY = 2;

interface Layer {
    rgb: Buffer;
    /** PHOTO, EDGE or EMPTY per pixel. */
    state: Uint8Array;
    empty: number;
}

/** The tile's pixels, or null for bytes that are not a 256² image. */
async function decode(bytes: Buffer): Promise<Buffer | null> {
    try {
        const { data, info } = await sharp(bytes)
            .removeAlpha()
            .toColourspace('srgb')
            .raw()
            .toBuffer({ resolveWithObject: true });
        return info.width === SIZE && info.height === SIZE && info.channels === 3 ? data : null;
    } catch {
        return null;
    }
}

/**
 * Which pixels the year has no photo for: white joined to a CORNER of the
 * tile. A flight's edge cuts the tile across, so the side without a photo
 * holds a corner. Real white does not in practice: over nine towns' industrial
 * zones (z16 and z18, 162 tiles, 2026-12-21) white roofs reached a tile's
 * border eight times and a corner never.
 */
function classify(rgb: Buffer): Layer {
    const state = new Uint8Array(PIXELS);
    const found: number[] = [];
    const visit = (p: number): void => {
        if (state[p] !== PHOTO || leastChannel(rgb, p) < WHITE) return;
        state[p] = EMPTY;
        found.push(p);
    };
    visit(0);
    visit(SIZE - 1);
    visit(PIXELS - SIZE);
    visit(PIXELS - 1);
    for (let i = 0; i < found.length; i++) {
        const p = found[i]!;
        const x = p % SIZE;
        if (x > 0) visit(p - 1);
        if (x < SIZE - 1) visit(p + 1);
        if (p >= SIZE) visit(p - SIZE);
        if (p < PIXELS - SIZE) visit(p + SIZE);
    }
    if (found.length < MIN_EMPTY) return { rgb, state: new Uint8Array(PIXELS), empty: 0 };
    markEdge(state);
    return { rgb, state, empty: found.length };
}

/** Marks as EDGE the photo pixels within HALO of an empty one (a square). */
function markEdge(state: Uint8Array): void {
    const near = new Uint8Array(PIXELS);
    const spread = (from: Uint8Array, is: number, to: Uint8Array, mark: number, step: number, line: number): void => {
        for (let l = 0; l < SIZE; l++) {
            for (const back of [false, true]) {
                let since = HALO + 1;
                for (let i = 0; i < SIZE; i++) {
                    const p = l * line + (back ? SIZE - 1 - i : i) * step;
                    since = from[p] === is ? 0 : since + 1;
                    if (since <= HALO && to[p] === PHOTO) to[p] = mark;
                }
            }
        }
    };
    spread(state, EMPTY, near, 1, 1, SIZE);
    const all = near.slice();
    spread(near, 1, all, 1, SIZE, 1);
    for (let p = 0; p < PIXELS; p++) if (all[p] && state[p] === PHOTO) state[p] = EDGE;
}

const leastChannel = (rgb: Buffer, p: number): number =>
    Math.min(rgb[p * 3]!, rgb[p * 3 + 1]!, rgb[p * 3 + 2]!);

export interface OrthoMosaicTile {
    bytes: Buffer;
    /** The year most of the photo is from. */
    year: number;
    /** Every year with pixels in it, in the order they were added. */
    years: number[];
}

/**
 * Collects years, newest first, until the tile is whole.
 *
 * A tile that one year covers is handed back as the bytes it came in, neither
 * decoded for output nor re-encoded, which is almost every tile.
 */
export class OrthoMosaic {
    private untouched: Buffer | null = null;
    private base: Layer | null = null;
    private readonly share = new Map<number, number>();

    /** Add a year's image. True when nothing is left to fill. */
    async add(year: number, bytes: Buffer): Promise<boolean> {
        const rgb = await decode(bytes);
        if (!rgb) {
            // Not an image this can judge. Served as it came when it is all
            // there is; never mixed into another year's photo.
            if (this.base) return false;
            this.untouched = bytes;
            this.share.set(year, PIXELS);
            return true;
        }
        const layer = classify(rgb);
        if (layer.empty === PIXELS) return false;

        if (!this.base) {
            this.untouched = bytes;
            this.base = layer;
            this.share.set(year, PIXELS - layer.empty);
            return layer.empty < MIN_EMPTY;
        }
        const base = this.base;
        let added = 0;
        for (let p = 0; p < PIXELS; p++) {
            const better =
                layer.state[p]! < base.state[p]! ||
                // Both beside an edge: the one with less white bled into it.
                (layer.state[p] === EDGE &&
                    base.state[p] === EDGE &&
                    leastChannel(layer.rgb, p) < leastChannel(base.rgb, p));
            if (!better) continue;
            if (base.state[p] === EMPTY) {
                base.empty--;
                added++;
            }
            base.state[p] = layer.state[p]!;
            layer.rgb.copy(base.rgb, p * 3, p * 3, p * 3 + 3);
        }
        if (added > 0) {
            this.untouched = null;
            this.share.set(year, added);
        }
        return base.empty < MIN_EMPTY;
    }

    /** The finished tile, or null when no year had a photo. */
    async finish(): Promise<OrthoMosaicTile | null> {
        const years = [...this.share.keys()];
        if (years.length === 0) return null;
        const year = years.reduce((a, b) => (this.share.get(b)! > this.share.get(a)! ? b : a));
        const base = this.base;
        if (this.untouched && (!base || base.empty === 0)) return { bytes: this.untouched, year, years };

        for (let p = 0; p < PIXELS; p++) {
            if (base!.state[p] === EMPTY) base!.rgb.set(ORTHO_GROUND_RGB, p * 3);
        }
        const bytes = await sharp(base!.rgb, { raw: { width: SIZE, height: SIZE, channels: 3 } })
            .jpeg({ quality: 85 })
            .toBuffer();
        return { bytes, year, years };
    }
}
