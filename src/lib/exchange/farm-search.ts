/**
 * What Борса's one search asks of the farm directory (#3861).
 *
 * The same reading the iPhone makes (`BoardFarmSearch`, agrent-ios). The board
 * searches crops and oblasti; the directory's `q` matches only a farm's NAME
 * and narrows by `oblast` and `crop` of their own. So the typed text is read
 * first: a crop goes as `crop`, an oblast as `oblast`, anything else is a name.
 *
 * ONE request per settled search. The directory takes one oblast and one crop,
 * and the anonymous read limit is per ADDRESS, shared by everybody behind one
 * mobile operator — so several chosen oblasti are narrowed here, over one
 * answer, rather than asked for one by one. `FARM_SEARCH_LIMIT` rows back means
 * there may be more, and the list says so.
 *
 * Pure, so the reading is tested without a screen.
 */
import { BULGARIA_REGIONS, regionByCode } from '@/lib/geo/bulgaria-regions';
import {
    COMMODITY_ALIASES,
    commoditiesMatchingPrefix,
    normalizeCommodity,
} from '@/lib/market/commodity-vocabulary';

/** The most the directory returns, and what this always asks for. */
export const FARM_SEARCH_LIMIT = 50;

/** Below this a letter or two starts several crops and oblasti and means none. */
const PREFIX_MIN = 3;

/** One published farm, as the directory lists it. */
export interface FarmHit {
    handle: string;
    displayName: string;
    tagline: string | null;
    oblast: string | null;
    crops: string[];
}

export interface FarmSearch {
    /** The directory path to read. */
    path: string;
    /** Narrows the answer where the directory could not. */
    keep: (hit: FarmHit) => boolean;
}

const fold = (text: string) => text.trim().toLowerCase();

/** `wheat` → «пшеница»: a farm types its crops in Bulgarian, whatever language this screen is in. */
function cropNameBg(slug: string): string | null {
    const crop = normalizeCommodity(slug);
    if (!crop) return null;
    const entry = Object.entries(COMMODITY_ALIASES).find(([alias, to]) => to === crop && /[а-я]/.test(alias));
    return entry?.[0] ?? null;
}

function typedCrop(text: string): string | null {
    const exact = normalizeCommodity(text);
    if (exact) return cropNameBg(exact);
    const starting = commoditiesMatchingPrefix(text, PREFIX_MIN);
    return starting.length === 1 ? cropNameBg(starting[0]) : null;
}

function typedOblast(text: string): string | null {
    const folded = fold(text);
    const names = BULGARIA_REGIONS.map((r) => ({ bg: r.nameBg, spelled: [fold(r.nameBg), fold(r.nameEn)] }));
    const exact = names.find((n) => n.spelled.includes(folded));
    if (exact) return exact.bg;
    if (folded.length < PREFIX_MIN) return null;
    const starting = names.filter((n) => n.spelled.some((s) => s.startsWith(folded)));
    return starting.length === 1 ? starting[0].bg : null;
}

/**
 * The directory search for what is typed and chosen on the board, or null when
 * nobody has searched for anything a farm can match — the board then shows
 * offers alone, as on the phone.
 */
export function boardFarmSearch(input: {
    text: string;
    regionCodes: readonly string[];
    commodities: readonly string[];
}): FarmSearch | null {
    const text = input.text.trim();
    const cropTyped = text ? typedCrop(text) : null;
    const oblastTyped = text && !cropTyped ? typedOblast(text) : null;
    const name = cropTyped || oblastTyped || text.length < 2 ? null : text;

    const cropsChosen = input.commodities.map(cropNameBg).filter((c): c is string => c !== null);
    // Only diesel or fertiliser chosen: a farm does not grow it.
    if (input.commodities.length > 0 && cropsChosen.length === 0) return null;
    const oblastsChosen = input.regionCodes
        .map((code) => regionByCode(code)?.nameBg)
        .filter((n): n is string => n !== undefined);

    // What is chosen wins over what is typed, for the crop and the oblast alike.
    const crops = cropsChosen.length > 0 ? cropsChosen : cropTyped ? [cropTyped] : [];
    const oblasts = oblastsChosen.length > 0 ? oblastsChosen : oblastTyped ? [oblastTyped] : [];
    if (!name && crops.length === 0 && oblasts.length === 0) return null;

    const params = new URLSearchParams({ limit: String(FARM_SEARCH_LIMIT) });
    // The directory answers 400 over 120 characters, and no farm's name is that long.
    if (name) params.set('q', name.slice(0, 120));
    if (oblasts.length === 1) params.set('oblast', oblasts[0]);
    if (crops.length === 1) params.set('crop', crops[0]);

    const oblastSet = new Set(oblasts.map(fold));
    const cropSet = new Set(crops.map(fold));
    return {
        path: `/api/public/farms?${params.toString()}`,
        keep: (hit) =>
            (oblastSet.size < 2 || (hit.oblast !== null && oblastSet.has(fold(hit.oblast))))
            && (cropSet.size < 2 || hit.crops.some((c) => cropSet.has(fold(c)))),
    };
}
