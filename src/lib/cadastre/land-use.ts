/**
 * Начин на трайно ползване: КАИС's own name for each code of farmland, the
 * code being `CadastreLookupParcel.nusetype` (#4096).
 *
 * Read on 2026-12-29 from the `usecode` / `usetype` columns of the «поземлени
 * имоти» archives of seven settlements (53 170 parcels): every code had one
 * name in all of them. Only codes seen there are listed, and only land the
 * archive calls farmland; any other answers null rather than a guess.
 */
const FARMLAND: Readonly<Record<string, string>> = {
    2500: 'Нива',
    2510: 'Зеленчукова градина',
    2530: 'Оранжерия с трайна конструкция',
    2550: 'Неизползвана нива (угар, орница)',
    2560: 'Изоставена орна земя',
    2570: 'Друг вид нива',
    2600: 'Овощна градина',
    2610: 'Лозе',
    2640: 'Разсадник',
    2650: 'Изоставено трайно насаждение',
    2660: 'Друг вид трайно насаждение',
    2700: 'Ливада',
    2710: 'Неизползвана ливада',
    2720: 'Изоставена ливада',
    2730: 'Друг вид ливада',
    2800: 'Пасище',
    2830: 'Друг вид земеделска земя',
    2840: 'Гори и храсти в земеделска земя',
    3700: 'Деградирала орна земя',
    3720: 'Деградирала ливада',
};

export const farmlandUse = (code: string | null | undefined): string | null => (code ? FARMLAND[code] ?? null : null);

/** «пасища, мери и ливади», which чл. 37в, ал. 2 ЗСПЗЗ keeps out of the agreement. */
export const isPasture = (landUse: string | null): boolean => landUse != null && /пасище|ливада/i.test(landUse);
