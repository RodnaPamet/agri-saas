/**
 * What counts as surface water for the no-fertiliser strips (roadmap step 2,
 * #3521) — from the cadastre first, then OpenStreetMap.
 *
 * Both orders name the same things: ДЗЕС 4 «езеро, язовир, поток, река или
 * канал… включително напоителни и отводнителни канали»; the nitrate programme
 * «реки, вкл. р. Дунав, потоци, канали, езера, язовири, Черно море». The
 * doubtful cases — ponds, fish ponds, ravines, water facilities, marsh — were
 * ruled IN by the owner (2026-12-18), on the cautious side: a strip shown
 * where none was needed costs a farmer a few metres of headland, while one
 * missed costs a penalty.
 *
 * Codes are the cadastre's НТП (`CadastreLookupParcel.nusetype`), with the
 * КАИС archive's own label beside each; read from the six archives production
 * holds on 2026-12-18.
 */

/** One vocabulary for both sources, so a client words a kind once. */
export type WaterKind =
    | 'river'
    | 'stream'
    | 'lake'
    | 'reservoir'
    | 'pond'
    | 'fishpond'
    | 'canal'
    | 'irrigation-canal'
    | 'drainage-canal'
    | 'drain'
    | 'swamp'
    | 'wetland'
    | 'spring'
    | 'facility'
    | 'ravine'
    | 'other';

/** КККР land-use codes that count, and the kind each one is. */
export const KKKR_WATER_CODES: Readonly<Record<string, WaterKind>> = {
    '3100': 'river', // Водно течение, река
    '3110': 'lake', // Езеро
    '3120': 'swamp', // Блато
    '3130': 'swamp', // Мочурище — ruled in by the owner; also ДЗЕС 2
    '3140': 'reservoir', // Язовир
    '3150': 'pond', // Водоем — ruled in
    '3160': 'fishpond', // Рибарник — ruled in
    '3180': 'reservoir', // За басейн с резервна вода за промишлено предприятие
    '3190': 'irrigation-canal', // Напоителен канал
    '3200': 'drainage-canal', // Отводнителен канал
    '3220': 'spring', // За извор на прясна вода
    '3240': 'facility', // За водностопанско, хидромелиоративно съоръжение — ruled in
    '3250': 'other', // За друг вид водно течение, водна площ, съоръжение
    '3930': 'ravine', // Дере — ruled in
};

/**
 * Geofabrik `fclass` values that count. Left out: `dock`, `glacier` (Rila's
 * snowfields) and `wetland_wet_meadow`, which is grassland that floods in
 * season rather than water.
 */
export const OSM_WATER_KINDS: Readonly<Record<string, WaterKind>> = {
    river: 'river',
    stream: 'stream',
    canal: 'canal',
    drain: 'drain',
    riverbank: 'river',
    water: 'lake',
    reservoir: 'reservoir',
    wetland: 'wetland',
    wetland_marsh: 'swamp',
    wetland_swamp: 'swamp',
    wetland_bog: 'wetland',
    wetland_reedbed: 'wetland',
    wetland_fen: 'wetland',
    wetland_saltmarsh: 'wetland',
};

export const KKKR_WATER_CODE_LIST = Object.keys(KKKR_WATER_CODES);
export const OSM_WATER_KIND_LIST = Object.keys(OSM_WATER_KINDS);

/** The strip widths the orders use: ДЗЕС 4 (5/10/50 m) and the programme's. */
export const STRIP_METRES = [5, 10, 50] as const;

export function waterKindOf(source: 'kkkr' | 'osm', raw: string): WaterKind {
    return (source === 'kkkr' ? KKKR_WATER_CODES[raw] : OSM_WATER_KINDS[raw]) ?? 'other';
}
