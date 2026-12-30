/**
 * What a farm has recorded for the yearly renewal in the register of farmers
 * (Наредба № 3 от 1999 г.; #4110, part 5): таблица 1 (the имоти) and таблица 2
 * (the areas by crop) of the анкетен формуляр, a form per землище (чл. 8, ал. 5).
 *
 * Nothing is guessed. The app does not hold the irrigated area, a second crop,
 * or whether an имот with no contract is the farmer's own: those stay empty.
 */
import type { RequestContext } from '../types';
import { runInTenantContext } from '@/lib/db-context';
import { ekatteOf } from '@/lib/cadastre/identifier';
import { farmlandUse } from '@/lib/cadastre/land-use';
import type { Art70Applicant } from '@/lib/arenda/art70';
import { registrationCrop } from '@/lib/arenda/registration-crops';
import { assertCanRead } from '../policies/common';
import { getArt70Data } from './art70';
import { fieldSettlement } from './cadastre-search';
import { MAX_PROPERTIES } from './land-properties';

/** Far above any farm here; reaching it is said on the paper. */
const PARCELS_READ = 5000;
/** Until this day a spring crop is «Намерения», and after it «Засети». */
const SPRING_SOWN_FROM = '04-01';

export interface RegistrationProperty {
    cadastralId: string;
    landUse: string | null;
    /** The contracts of the farming year; empty when it has none. */
    kinds: Array<'ARENDA' | 'NAEM'>;
    areaHa: number | null;
}

export interface RegistrationArea {
    /** «3001», or the several a name may be; empty for a name the form does not know. */
    codes: readonly string[];
    name: string;
    areaHa: number;
    /** Column 5 of the form rather than column 3. */
    intended: boolean;
}

export interface RegistrationForm {
    /** Null for fields that name no settlement. */
    ekatte: string | null;
    settlement: string | null;
    properties: RegistrationProperty[];
    crops: RegistrationArea[];
    /** Fields left out of `crops`, or in it with less than their area. */
    parcelsWithoutCrop: number;
    parcelsWithoutArea: number;
}

export interface FarmRegistration {
    farmingYear: number;
    applicant: Art70Applicant;
    forms: RegistrationForm[];
    /** More was recorded than was read. */
    truncated: boolean;
}

/** The farming year a day is in, by the calendar year it began in: 1 October to 30 September. */
export function farmingYearOn(today: string): number {
    const year = Number(today.slice(0, 4));
    return today.slice(5) >= '10-01' ? year : year - 1;
}

const ha = (v: number) => Math.round(v * 10_000) / 10_000;

export async function getFarmRegistration(ctx: RequestContext, today: string): Promise<FarmRegistration> {
    assertCanRead(ctx);
    const farmingYear = farmingYearOn(today);
    const register = await getArt70Data(ctx, farmingYear);
    const contracted = register.settlements.flatMap((s) => s.properties);

    const { own, uses, parcels, names } = await runInTenantContext(ctx, async (db) => {
        const own = await db.landProperty.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null, id: { notIn: contracted.map((p) => p.propertyId) } },
            select: { cadastralId: true, areaDca: true },
            orderBy: { id: 'asc' },
            take: MAX_PROPERTIES,
        });
        const parcels = await db.parcel.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null, location: { deletedAt: null } },
            select: { name: true, cadastralId: true, ekatte: true, cropType: true, areaHa: true },
            orderBy: { id: 'asc' },
            take: PARCELS_READ + 1,
        });
        const uses = await db.cadastreLookupParcel.findMany({
            where: { cadastralId: { in: own.map((p) => p.cadastralId) } },
            select: { cadastralId: true, nusetype: true },
            take: MAX_PROPERTIES,
        });
        const codes = [...own.map((p) => ekatteOf(p.cadastralId)), ...parcels.map(fieldSettlement)].filter((e): e is string => e !== null);
        const names = await db.cadastreSettlementFolder.findMany({
            where: { ekatte: { in: [...new Set(codes)] } },
            select: { ekatte: true, name: true },
            take: PARCELS_READ,
        });
        return { own, uses, parcels, names };
    });

    const nameOf = new Map([
        ...names.map((n) => [n.ekatte, n.name?.trim() || null] as const),
        ...register.settlements.map((s) => [s.ekatte, s.name] as const),
    ]);
    const useOf = new Map(uses.map((u) => [u.cadastralId, farmlandUse(u.nusetype)]));
    const forms = new Map<string | null, RegistrationForm>();
    const formOf = (ekatte: string | null) => {
        const form = forms.get(ekatte) ?? {
            ekatte, settlement: ekatte === null ? null : nameOf.get(ekatte) ?? null,
            properties: [], crops: [], parcelsWithoutCrop: 0, parcelsWithoutArea: 0,
        };
        forms.set(ekatte, form);
        return form;
    };

    for (const p of contracted) {
        formOf(ekatteOf(p.cadastralId)).properties.push({
            cadastralId: p.cadastralId, landUse: p.landUse,
            kinds: [...new Set(p.contracts.map((c) => c.kind))],
            areaHa: p.areaDca === null ? null : ha(p.areaDca / 10),
        });
    }
    for (const p of own) {
        formOf(ekatteOf(p.cadastralId)).properties.push({
            cadastralId: p.cadastralId, landUse: useOf.get(p.cadastralId) ?? null, kinds: [],
            areaHa: p.areaDca === null ? null : ha(Number(p.areaDca) / 10),
        });
    }
    const beforeSpring = today < `${farmingYear + 1}-${SPRING_SOWN_FROM}`;
    for (const p of parcels.slice(0, PARCELS_READ)) {
        const form = formOf(fieldSettlement(p));
        if (p.areaHa === null) form.parcelsWithoutArea += 1;
        const written = p.cropType?.trim();
        if (!written) {
            form.parcelsWithoutCrop += 1;
            continue;
        }
        const crop = registrationCrop(written);
        const name = crop?.name ?? written;
        const row = form.crops.find((r) => r.name === name)
            ?? form.crops[form.crops.push({ codes: crop?.codes ?? [], name, areaHa: 0, intended: beforeSpring && crop?.spring === true }) - 1];
        row.areaHa = ha(row.areaHa + Number(p.areaHa ?? 0));
    }

    const inOrder = new Intl.Collator('bg', { numeric: true });
    for (const form of forms.values()) {
        form.properties.sort((a, b) => inOrder.compare(a.cadastralId, b.cadastralId));
        // The form's own order, which is by the digits and not by the number (30031 is
        // before 3004); what it has no code for is last.
        form.crops.sort((a, b) => {
            const [x, y] = [a.codes[0] ?? '9999', b.codes[0] ?? '9999'];
            return x === y ? inOrder.compare(a.name, b.name) : x < y ? -1 : 1;
        });
    }
    return {
        farmingYear,
        applicant: register.applicant,
        forms: [...forms.values()].sort((a, b) => (a.ekatte === null ? 1 : b.ekatte === null ? -1 : inOrder.compare(a.ekatte, b.ekatte))),
        truncated: register.truncated || parcels.length > PARCELS_READ || own.length === MAX_PROPERTIES,
    };
}
