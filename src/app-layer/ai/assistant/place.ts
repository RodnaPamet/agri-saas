/**
 * The field a treatment was done on, from what the farmer SAID — agri-saas#3162.
 *
 * Owner ruling 2026-11-17: the assistant asks until a treatment is complete,
 * field included, then opens «Нов запис» filled. The farmer names the field
 * three ways, all three wanted: a block's name, a parcel or cadastral number,
 * or a crop. The model passes the WORDS; this resolves them to parcels the
 * person can read, through `listParcelPlaceOptions`. The model never sends or
 * sees an id it could have invented — the ids in the draft come from this
 * read, which is the `links.ts` guarantee applied to a draft.
 *
 * ## A word that does not resolve to exactly one thing is a QUESTION
 *
 * Two blocks whose names both contain «север», or a number matching nothing,
 * are not guessed at: they come back as `unresolved`, with the candidates
 * named, for the model to ask about. A wrong field in a regulated register is
 * worse than one more question.
 */
import { listParcelPlaceOptions } from '@/app-layer/usecases/parcel';
import type { RequestContext } from '@/app-layer/types';
import { normalizeCommodity } from '@/lib/market/commodity-vocabulary';

export interface PlaceWords {
    /**
     * A block («Север»): every parcel in it. A parcel's name said for a block is
     * that parcel (#3904), and a village («Дерманци») every parcel in its land.
     */
    readonly block?: string;
    /** Parcel names or cadastral numbers, one parcel each. Of the block, when one is said and has them. */
    readonly parcels?: readonly string[];
    /** A crop («пшеница»): of the named field, or every parcel growing it when no field is named. */
    readonly crop?: string;
}

export interface ResolvedParcel {
    readonly id: string;
    /** «Север · Парцел 3», for the form and the model alike. */
    readonly label: string;
    /**
     * The parcel's stored crop. The form records ONE crop per treatment — it
     * picks the crop, then that crop's parcels — so it needs the crop to open
     * on, and the tool needs it to ask when a field spans two.
     */
    readonly crop: string | null;
}

export interface Unresolved {
    readonly said: string;
    /** Up to five names to offer back, when the word matched several. */
    readonly candidates: readonly string[];
}

export interface PlaceResolution {
    readonly parcels: readonly ResolvedParcel[];
    readonly unresolved: readonly Unresolved[];
}

type Option = Awaited<ReturnType<typeof listParcelPlaceOptions>>[number];

/** Lower case, trimmed, inner spaces collapsed, a leading «блок»/«парцел»/«имот» dropped. */
export function fold(word: string): string {
    return word
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^(блок|блока|парцел|парцела|имот|имота|нива|нивата)\s+/u, '')
        .replace(/[«»"„“]/g, '')
        .trim();
}

/** A cadastral number compared without spaces: «12345.67.89». */
function compact(word: string): string {
    return word.replace(/\s+/g, '').toLowerCase();
}

/**
 * «Север · Нивата до реката (20688.13)» — the farmer's nickname first when
 * there is one (#3169), with the field number beside it so the draft still
 * names the record the ДНЕВНИК prints.
 */
function label(o: Option): string {
    const nick = o.displayName?.trim();
    return nick ? `${o.locationName} · ${nick} (${o.name})` : `${o.locationName} · ${o.name}`;
}

function sameCrop(said: string, stored: string | null): boolean {
    if (!stored) return false;
    if (fold(said) === fold(stored)) return true;
    const a = cropOf(said);
    return a !== null && a === normalizeCommodity(stored);
}

/**
 * Bulgarian definite endings, longest first — «царевицата», «ечемикът»,
 * «слънчогледа», «пшениците». #3467: a farmer writes the crop WITH its article
 * («торих царевицата»), the vocabulary holds the bare noun, and the match
 * failed, so the assistant asked which block a field named by its crop was in.
 */
const DEFINITE_ENDINGS = ['ите', 'та', 'ът', 'ят', 'те', 'а', 'я'] as const;

/** The canonical crop a word names, with or without its article. */
export function cropOf(said: string): string | null {
    const word = said.trim();
    const direct = normalizeCommodity(word);
    if (direct !== null) return direct;
    for (const ending of DEFINITE_ENDINGS) {
        if (word.length > ending.length + 2 && word.toLowerCase().endsWith(ending)) {
            const bare = normalizeCommodity(word.slice(0, -ending.length));
            if (bare !== null) return bare;
        }
    }
    return null;
}

/**
 * The parcels one word means: by cadastral number, name or nickname (#3169),
 * then by one word of the name («2» is «Север 2»), then by a part of it.
 */
export function parcelsCalled(among: readonly Option[], raw: string): readonly Option[] {
    const said = fold(raw);
    if (said === '') return [];
    const names = (o: Option) => [fold(o.name), ...(o.displayName ? [fold(o.displayName)] : [])];
    const tiers: readonly ((o: Option) => boolean)[] = [
        (o) => (!!o.cadastralId && compact(o.cadastralId) === compact(said)) || names(o).includes(said),
        (o) => names(o).some((name) => name.split(' ').includes(said)),
        (o) => names(o).some((name) => name.includes(said)),
    ];
    for (const fits of tiers) {
        const hits = among.filter(fits);
        if (hits.length > 0) return hits;
    }
    return [];
}

/** Parcels that share a word with one that does not exist: «Север 1» for «Север 30». */
function parcelsLike(among: readonly Option[], raw: string): readonly Option[] {
    const words = fold(raw).split(' ').filter((word) => /\p{L}{3}/u.test(word));
    return among.filter((o) => words.some((word) => fold(`${o.locationName} ${o.name} ${o.displayName ?? ''}`).includes(word)));
}

/** «Дерманци» of «Дерманци (20688)», as the diary prints the землище. */
export const landName = (district: string | null | undefined): string | null =>
    district?.replace(/\s*\(\d{5}\)\s*$/, '').trim() || null;

/** The parcels in a village's land. The whole name only: «Ново» is not «Ново село». */
function parcelsOfLand(options: readonly Option[], raw: string): readonly Option[] {
    const said = fold(raw).replace(/^(землище|землището|село|с\.|гр\.|град)\s*(на\s+)?/u, '');
    return said === '' ? [] : options.filter((o) => fold(landName(o.landDistrict) ?? '') === said);
}

/** Resolve the words against one read of the farm's parcels. */
export function resolveAgainst(options: readonly Option[], words: PlaceWords): PlaceResolution {
    const chosen = new Map<string, ResolvedParcel>();
    const unresolved: Unresolved[] = [];
    const take = (o: Option) => chosen.set(o.id, { id: o.id, label: label(o), crop: o.cropType });

    let inBlock: readonly Option[] = [];
    if (words.block !== undefined) {
        const said = fold(words.block);
        const blocks = new Map<string, string>();
        for (const o of options) blocks.set(o.locationId, o.locationName);
        let hits = [...blocks].filter(([, name]) => fold(name) === said);
        if (hits.length === 0) hits = [...blocks].filter(([, name]) => said !== '' && fold(name).includes(said));
        if (hits.length === 1) {
            const [id] = hits[0] as [string, string];
            inBlock = options.filter((o) => o.locationId === id);
        } else if (hits.length > 1) {
            unresolved.push({ said: words.block, candidates: hits.slice(0, 5).map(([, n]) => n) });
        } else {
            // «Юг 1» is a parcel, and a farmer does not say which of the two it is.
            const parcels = parcelsCalled(options, words.block);
            const inLand = parcels.length === 0 ? parcelsOfLand(options, words.block) : [];
            if (parcels.length === 1) take(parcels[0] as Option);
            else if (inLand.length > 0) inLand.forEach(take);
            else unresolved.push({ said: words.block, candidates: parcels.slice(0, 5).map(label) });
        }
    }

    // «Парцел 2 в Север» is one parcel, never the whole block and that parcel.
    // A block with none of the parcels said is a place of its own beside them,
    // when they are somewhere else. One that is nowhere was misheard («Север 30»
    // for «Север 3 с 200»): the whole block is not what was said, and taking it
    // had the person asked about its crops and never about the parcel (#3901).
    const said = (words.parcels ?? []).map((raw) => {
        const here = parcelsCalled(inBlock, raw);
        return { raw, here, hits: here.length > 0 ? here : parcelsCalled(options, raw) };
    });
    if (said.every(({ here, hits }) => here.length === 0 && hits.length > 0)) inBlock.forEach(take);

    for (const { raw, hits } of said) {
        if (hits.length === 1) take(hits[0] as Option);
        else {
            const like = hits.length > 0 ? hits : inBlock.length > 0 ? inBlock : parcelsLike(options, raw);
            unresolved.push({ said: raw, candidates: like.slice(0, 5).map(label) });
        }
    }

    // Beside a field it says which part of it, never the farm's other fields of
    // that crop: «пшеницата в Север» (#4123). The field with none of it is asked about.
    if (words.crop !== undefined && chosen.size > 0) {
        const named = [...chosen.values()];
        const growing = named.filter((p) => sameCrop(words.crop as string, p.crop));
        if (growing.length > 0) {
            for (const p of named) if (!growing.includes(p)) chosen.delete(p.id);
        } else if (named.some((p) => p.crop?.trim())) {
            unresolved.push({ said: words.crop, candidates: [...new Set(named.flatMap((p) => (p.crop?.trim() ? [p.crop] : [])))].slice(0, 5) });
        }
    } else if (words.crop !== undefined && unresolved.length === 0) {
        const hits = options.filter((o) => sameCrop(words.crop as string, o.cropType));
        if (hits.length > 0) hits.forEach(take);
        else {
            const grown = [...new Set(options.map((o) => o.cropType).filter((c): c is string => !!c))];
            unresolved.push({ said: words.crop, candidates: grown.slice(0, 5) });
        }
    }

    return { parcels: [...chosen.values()], unresolved };
}

/**
 * Why resolved parcels cannot go on ONE treatment record, or null when they
 * can. The form records one crop per treatment and lists only parcels that
 * carry a crop, so a field spanning two crops, or a parcel with none, is a
 * question to ask rather than a form that cannot show what it was given.
 */
export function oneCropProblem(parcels: readonly ResolvedParcel[]): Unresolved | null {
    const bare = parcels.filter((p) => !p.crop?.trim());
    if (bare.length > 0) {
        return {
            said: 'field has no crop recorded — set the crop in «Карта», or name other parcels',
            candidates: bare.slice(0, 5).map((p) => p.label),
        };
    }
    const crops = [...new Set(parcels.map((p) => (p.crop as string).trim().toLowerCase()))];
    if (crops.length > 1) {
        return {
            said: 'these parcels grow different crops — one treatment record covers one crop; ask which',
            candidates: [...new Set(parcels.map((p) => p.crop as string))].slice(0, 5),
        };
    }
    return null;
}

/** Resolve the words for the caller's farm. A READ; writes nothing. */
export async function resolvePlace(ctx: RequestContext, words: PlaceWords): Promise<PlaceResolution> {
    if (words.block === undefined && !words.parcels?.length && words.crop === undefined) {
        return { parcels: [], unresolved: [] };
    }
    return resolveAgainst(await listParcelPlaceOptions(ctx), words);
}

export interface OneParcel {
    readonly parcel: ResolvedParcel | null;
    readonly unresolved: readonly Unresolved[];
}

/**
 * The ONE parcel a field record is about (#3891). A block and a parcel said
 * together narrow each other («парцел 3 в Север»), where `resolveAgainst` adds
 * them up: a treatment covers both, a note is written on one. A block alone
 * answers only when it has a single parcel; otherwise its parcels are the
 * choice to put to the person.
 */
export function resolveOneAgainst(
    options: readonly Option[],
    words: { readonly block?: string; readonly parcel?: string },
): OneParcel {
    let among = options;
    let said = words.parcel;
    if (words.block !== undefined) {
        const block = resolveAgainst(options, { block: words.block });
        if (block.unresolved.length > 0) return { parcel: null, unresolved: block.unresolved };
        const ids = new Set(block.parcels.map((p) => p.id));
        among = options.filter((o) => ids.has(o.id));
        said ??= words.block;
    }
    if (said === undefined) return { parcel: null, unresolved: [] };
    const found = words.parcel === undefined
        ? { parcels: among.map((o) => ({ id: o.id, label: label(o), crop: o.cropType })), unresolved: [] }
        : resolveAgainst(among, { parcels: [words.parcel] });
    if (found.parcels.length === 1) return { parcel: found.parcels[0] as ResolvedParcel, unresolved: [] };
    if (found.unresolved.length > 0) return { parcel: null, unresolved: found.unresolved };
    return { parcel: null, unresolved: [{ said, candidates: found.parcels.slice(0, 5).map((p) => p.label) }] };
}

export async function resolveOneParcel(
    ctx: RequestContext,
    words: { readonly block?: string; readonly parcel?: string },
): Promise<OneParcel> {
    if (words.block === undefined && words.parcel === undefined) return { parcel: null, unresolved: [] };
    return resolveOneAgainst(await listParcelPlaceOptions(ctx), words);
}
