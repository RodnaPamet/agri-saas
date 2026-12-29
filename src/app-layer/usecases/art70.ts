/**
 * What «Заявление по чл. 70, ал. 1 от ППЗСПЗЗ» says, from the «Аренда»
 * register (#3636; owner, 2026-12-28): the имоти a farm uses under contract in
 * one farming year (1 October to 30 September), by землище, because the form
 * is filed per землище.
 *
 * Nothing is guessed. What the register does not hold is returned as a gap and
 * printed as an empty line. A contract with no имот in the register and an имот
 * with no contract that year, which can be on no application, are named.
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import {
    art70Gaps, contractNumber, distinctContracts,
    type Art70Applicant, type Art70Choice, type Art70Data, type Art70Property, type Art70Settlement,
} from '@/lib/arenda/art70';
import { carriesEgn } from '@/lib/arenda/identity-numbers';
import { isValidEik } from '@/lib/bg-identifiers';
import { ekatteOf } from '@/lib/cadastre/identifier';
import { farmlandUse } from '@/lib/cadastre/land-use';
import { dayKeyInTz, farmDayRange, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { codedBadRequest } from '@/lib/errors/types';
import type { Prisma } from '@prisma/client';
import type { Art70DocumentInput } from '../schemas/land-rent.schemas';
import { resolveSettlementIndexes } from './cadastre-settlement-index';
import { MAX_PROPERTIES } from './land-properties';
import { RENT_LEASE_CAP } from './land-rent';

const day = (d: Date | null) => (d ? dayKeyInTz(d, FARM_TIME_ZONE) : null);
const said = (v: string | null | undefined) => v?.trim() || null;

/** The farm as the applicant. An ЕГН typed into a field leaves that field empty. */
function applicantOf(profile: {
    producerName: string | null; eik: string | null; address: string | null;
    settlement: string | null; municipality: string | null; oblast: string | null;
} | null): Art70Applicant {
    let egnWithheld = false;
    const printable = (v: string | null | undefined) => {
        const text = said(v);
        if (!text || !carriesEgn(text)) return text;
        egnWithheld = true;
        return null;
    };
    const eik = said(profile?.eik);
    return {
        name: printable(profile?.producerName),
        // Free text until staff verify it, so it may be somebody's ЕГН.
        eik: eik && isValidEik(eik) ? eik : null,
        street: printable(profile?.address),
        settlement: printable(profile?.settlement),
        municipality: printable(profile?.municipality),
        oblast: printable(profile?.oblast),
        egnWithheld,
    };
}

/** The contracts in force at any time in a farming year, for the page and for the reminders. */
export function inFarmingYear(farmingYear: number) {
    return {
        deletedAt: null,
        AND: [
            { OR: [{ startDate: null }, { startDate: { lt: farmDayRange(`${farmingYear + 1}-09-30`).end } }] },
            // A contract «до 01.10» ends as the farming year begins, so it is not in it.
            { OR: [{ endDate: null }, { endDate: { gte: farmDayRange(`${farmingYear}-10-02`).start } }] },
        ],
    } satisfies Prisma.ParcelLeaseWhereInput;
}

export async function getArt70Data(ctx: RequestContext, farmingYear: number): Promise<Art70Data> {
    assertCanRead(ctx);
    const inForce = { tenantId: ctx.tenantId, ...inFarmingYear(farmingYear) } satisfies Prisma.ParcelLeaseWhereInput;

    const unread = new Set<string>();
    const data = await runInTenantContext(ctx, async (db): Promise<Art70Data> => {
        const [profile, found, uncontracted] = await Promise.all([
            db.farmProfile.findUnique({
                where: { tenantId: ctx.tenantId },
                select: { producerName: true, eik: true, address: true, settlement: true, municipality: true, oblast: true },
            }),
            db.parcelLease.findMany({
                where: inForce,
                select: {
                    id: true, lessorName: true, kind: true, documentRef: true, startDate: true, endDate: true,
                    officeRegistered: true, entryNumber: true, entryDate: true,
                    parcel: { select: { name: true } },
                    properties: {
                        where: { property: { deletedAt: null } },
                        select: { property: { select: { id: true, cadastralId: true, areaDca: true } } },
                    },
                },
                orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
                take: RENT_LEASE_CAP + 1,
            }),
            // A contract that ran out and was not renewed here takes its имоти
            // off the paper, so they are named.
            db.landProperty.findMany({
                where: { tenantId: ctx.tenantId, deletedAt: null, leases: { none: { lease: inForce } } },
                select: { cadastralId: true },
                take: MAX_PROPERTIES,
            }),
        ]);

        const byProperty = new Map<string, Art70Property>();
        const contractsWithoutProperties: Art70Data['contractsWithoutProperties'] = [];
        for (const lease of found.slice(0, RENT_LEASE_CAP)) {
            if (lease.properties.length === 0) {
                contractsWithoutProperties.push({ leaseId: lease.id, lessorName: lease.lessorName, parcelName: lease.parcel.name });
            }
            for (const { property } of lease.properties) {
                const row = byProperty.get(property.id) ?? {
                    propertyId: property.id,
                    cadastralId: property.cadastralId,
                    areaDca: property.areaDca == null ? null : Number(property.areaDca),
                    landUse: null,
                    contracts: [],
                    gaps: [],
                };
                row.contracts.push({
                    leaseId: lease.id,
                    lessorName: lease.lessorName,
                    kind: lease.kind,
                    // One that is somebody's ЕГН is not printed; the row then says it has no number.
                    number: carriesEgn(lease.documentRef ?? '') ? null : contractNumber(lease.documentRef),
                    startsOn: day(lease.startDate),
                    endsOn: day(lease.endDate),
                    registered: lease.officeRegistered,
                    entryNumber: carriesEgn(lease.entryNumber ?? '') ? null : said(lease.entryNumber),
                    entryDate: day(lease.entryDate),
                });
                byProperty.set(property.id, row);
            }
        }

        // Column 4, from КАИС's own file. A settlement nobody has looked at yet
        // has no rows, and is asked for once this transaction is over.
        const uses = await db.cadastreLookupParcel.findMany({
            where: { cadastralId: { in: [...byProperty.values()].map((p) => p.cadastralId) } },
            select: { cadastralId: true, nusetype: true },
            take: byProperty.size,
        });
        const useOf = new Map(uses.map((u) => [u.cadastralId, farmlandUse(u.nusetype)]));

        const settlements = new Map<string, Art70Settlement>();
        for (const row of byProperty.values()) {
            const ekatte = ekatteOf(row.cadastralId);
            if (!ekatte) continue; // unreachable: the register stores checked КИ numbers only
            const at = settlements.get(ekatte) ?? { ekatte, name: null, landUsePending: false, properties: [] };
            const property = { ...row, landUse: useOf.get(row.cadastralId) ?? null, contracts: distinctContracts(row.contracts) };
            if (!useOf.has(row.cadastralId)) unread.add(ekatte);
            at.properties.push({ ...property, gaps: art70Gaps(property, farmingYear) });
            settlements.set(ekatte, at);
        }
        const names = await db.cadastreSettlementFolder.findMany({
            where: { ekatte: { in: [...settlements.keys()] } },
            select: { ekatte: true, name: true },
            take: settlements.size,
        });
        for (const { ekatte, name } of names) settlements.get(ekatte)!.name = said(name);
        const inOrder = new Intl.Collator('en', { numeric: true });
        for (const s of settlements.values()) s.properties.sort((a, b) => inOrder.compare(a.cadastralId, b.cadastralId));

        return {
            farmingYear,
            applicant: applicantOf(profile),
            settlements: [...settlements.values()].sort((a, b) => inOrder.compare(a.ekatte, b.ekatte)),
            contractsWithoutProperties,
            propertiesWithoutContract: uncontracted.map((p) => p.cadastralId).sort(inOrder.compare),
            truncated: found.length > RENT_LEASE_CAP,
            leaseCap: RENT_LEASE_CAP,
        };
    });
    if (unread.size > 0) {
        const { pending } = await resolveSettlementIndexes(ctx, [...unread]);
        for (const s of data.settlements) s.landUsePending = pending.has(s.ekatte);
    }
    return data;
}

export interface Art70Document {
    farmingYear: number;
    applicant: Art70Applicant;
    settlement: Pick<Art70Settlement, 'ekatte' | 'name'>;
    /** Приложение 1. */
    wish: Art70Property[];
    /** Приложение 2. */
    notWish: Art70Property[];
}

/**
 * One землище's application, sorted by the farmer's own choices. They have to
 * name exactly what the register holds now: a парцел added or removed since
 * the page was read would otherwise be left off, or signed for, unseen.
 */
export async function getArt70Document(ctx: RequestContext, input: Art70DocumentInput): Promise<Art70Document> {
    const data = await getArt70Data(ctx, input.farmingYear);
    const settlement = data.settlements.find((s) => s.ekatte === input.ekatte);
    const choices = new Map<string, Art70Choice>(input.choices.map((c) => [c.propertyId, c.choice]));
    if (
        !settlement
        || choices.size !== settlement.properties.length
        || !settlement.properties.every((p) => choices.has(p.propertyId))
    ) {
        throw codedBadRequest('ART70_REGISTER_CHANGED', 'The register changed since these choices were made. Read it again.');
    }
    const chosen = (choice: Art70Choice) => settlement.properties.filter((p) => choices.get(p.propertyId) === choice);
    const [wish, notWish] = [chosen('WISH'), chosen('NOT_WISH')];
    if (wish.length + notWish.length === 0) {
        throw codedBadRequest('ART70_NOTHING_CHOSEN', 'Every parcel was left out, so there is nothing to apply for.');
    }
    return { farmingYear: data.farmingYear, applicant: data.applicant, settlement, wish, notWish };
}
