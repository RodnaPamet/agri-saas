/**
 * The beekeepers' notice in ЕПОРД (БАБХ, epord.bfsa.bg) — #3620.
 *
 * Owner 2026-12-19/20: spraying only; Agrent PREPARES the notice and the
 * farmer submits it in ЕПОРД themselves. Agrent never holds an ЕПОРД
 * password and never posts there.
 *
 * The rules below are ЕПОРД's own, from БАБХ's «Ръководство за
 * потребителите» v1.0 and the platform's form:
 *
 * - a notice is entered «не по-късно от 72 часа и не по-рано от 15 дни
 *   преди планираното начало»;
 * - it lasts «не повече от 24 часа» (the form rounds both ends to the hour);
 * - it names ONE block — the ФБ from СИЗП chosen on ЕПОРД's map — with its
 *   area, crop, and each product with its dose per decare;
 * - on «Запиши» ЕПОРД emails and texts every beekeeper with an apiary within
 *   3 km of the block.
 *
 * So a treatment over parcels in several ФБ is several notices, and the
 * area that goes into each is the part of the parcels inside THAT block.
 */

export const EPORD_MIN_LEAD_HOURS = 72;
export const EPORD_MAX_LEAD_DAYS = 15;
export const EPORD_MAX_DURATION_HOURS = 24;
/** ЕПОРД's form refuses an area under this. */
export const EPORD_MIN_AREA_DKA = 0.1;
export const EPORD_URL = 'https://epord.bfsa.bg';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Where a start lies against ЕПОРД's window. `tooEarly` can be prepared now
 * and submitted from `opensAt`; `tooLate` cannot be submitted at all.
 */
export type EpordWindowState = 'open' | 'tooEarly' | 'tooLate';

export interface EpordWindow {
    state: EpordWindowState;
    /** The first moment ЕПОРД accepts it: 15 days before the start. */
    opensAt: Date;
    /** The last moment ЕПОРД accepts it: 72 hours before the start. */
    closesAt: Date;
}

export function epordWindow(startAt: Date, now: Date): EpordWindow {
    const opensAt = new Date(startAt.getTime() - EPORD_MAX_LEAD_DAYS * 24 * HOUR_MS);
    const closesAt = new Date(startAt.getTime() - EPORD_MIN_LEAD_HOURS * HOUR_MS);
    const state: EpordWindowState = now < opensAt ? 'tooEarly' : now > closesAt ? 'tooLate' : 'open';
    return { state, opensAt, closesAt };
}

/** Why a start and end cannot be one notice, or null when they can. */
export type EpordTimeProblem = 'notWholeHours' | 'endNotAfterStart' | 'tooLong';

export function epordTimeProblem(startAt: Date, endAt: Date): EpordTimeProblem | null {
    const whole = (d: Date) => d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
    if (!whole(startAt) || !whole(endAt)) return 'notWholeHours';
    if (endAt.getTime() <= startAt.getTime()) return 'endNotAfterStart';
    if (endAt.getTime() - startAt.getTime() > EPORD_MAX_DURATION_HOURS * HOUR_MS) return 'tooLong';
    return null;
}

/** One parcel's overlap with one ФБ, as PostGIS measured it. */
export interface EpordPiece {
    blockId: string;
    parcelId: string;
    parcelName: string;
    crop: string | null;
    /** The overlap, square metres. */
    areaM2: number;
    /** The whole parcel, square metres. */
    parcelAreaM2: number;
}

export interface EpordBlock {
    /** The ФБ number as ЕПОРД's map labels it («20898-149-1»). */
    blockId: string;
    /** The parcels' part inside this block, decares, two decimals. */
    areaDka: number;
    /** The parcels' crops, distinct, in the order met; empty when none is set. */
    crops: string[];
    parcels: Array<{ id: string; name: string }>;
}

/**
 * An overlap this small is the outlines disagreeing at a shared edge, not a
 * part of the field in another block: under 2 % of the parcel, or under the
 * least area ЕПОРД takes.
 */
const SLIVER_SHARE = 0.02;

/** The pieces, grouped into one card per block, slivers dropped, by number. */
export function epordBlocks(pieces: EpordPiece[]): EpordBlock[] {
    const byBlock = new Map<string, { areaM2: number; crops: string[]; parcels: Map<string, string> }>();
    for (const p of pieces) {
        if (p.areaM2 / 1000 < EPORD_MIN_AREA_DKA) continue;
        if (p.parcelAreaM2 > 0 && p.areaM2 / p.parcelAreaM2 < SLIVER_SHARE) continue;
        const block = byBlock.get(p.blockId) ?? { areaM2: 0, crops: [] as string[], parcels: new Map<string, string>() };
        block.areaM2 += p.areaM2;
        const crop = p.crop?.trim();
        if (crop && !block.crops.includes(crop)) block.crops.push(crop);
        block.parcels.set(p.parcelId, p.parcelName);
        byBlock.set(p.blockId, block);
    }
    return [...byBlock.entries()]
        .map(([blockId, b]) => ({
            blockId,
            areaDka: Math.round((b.areaM2 / 1000) * 100) / 100,
            crops: b.crops,
            parcels: [...b.parcels.entries()].map(([id, name]) => ({ id, name })),
        }))
        .filter((b) => b.areaDka >= EPORD_MIN_AREA_DKA)
        .sort((a, b) => a.blockId.localeCompare(b.blockId, 'bg', { numeric: true }));
}
