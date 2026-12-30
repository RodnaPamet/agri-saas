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
import { logEvent } from '../events/audit';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import {
    art70Changes, art70Gaps, contractNumber, distinctContracts, filedProperty,
    type Art70Applicant, type Art70Choice, type Art70Data, type Art70FiledProperty, type Art70Property, type Art70Settlement,
} from '@/lib/arenda/art70';
import { carriesEgn } from '@/lib/arenda/identity-numbers';
import { isValidEik } from '@/lib/bg-identifiers';
import { ekatteOf } from '@/lib/cadastre/identifier';
import { farmlandUse } from '@/lib/cadastre/land-use';
import { dayKeyInTz, farmDayRange, farmToday, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import type { Prisma } from '@prisma/client';
import type { Art70DocumentInput, Art70FilingInput } from '../schemas/land-rent.schemas';
import { resolveSettlementIndexes } from './cadastre-settlement-index';
import { MAX_PROPERTIES } from './land-properties';
import { RENT_LEASE_CAP } from './land-rent';

/** Two землища for every contract would still fit. */
const FILINGS_READ = 500;

const blankSettlement = (ekatte: string): Art70Settlement => ({ ekatte, name: null, landUsePending: false, properties: [], filed: null });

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
        const [profile, found, uncontracted, filings] = await Promise.all([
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
            // The newest of each землище: a second application replaces the first.
            db.art70Filing.findMany({
                where: { tenantId: ctx.tenantId, farmingYear },
                select: { id: true, ekatte: true, filedOn: true, propertiesJson: true },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                distinct: ['ekatte'],
                take: FILINGS_READ,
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
            const at = settlements.get(ekatte) ?? blankSettlement(ekatte);
            const property = { ...row, landUse: useOf.get(row.cadastralId) ?? null, contracts: distinctContracts(row.contracts) };
            if (!useOf.has(row.cadastralId)) unread.add(ekatte);
            at.properties.push({ ...property, gaps: art70Gaps(property, farmingYear) });
            settlements.set(ekatte, at);
        }
        for (const { ekatte } of filings) if (!settlements.has(ekatte)) settlements.set(ekatte, blankSettlement(ekatte));
        const names = await db.cadastreSettlementFolder.findMany({
            where: { ekatte: { in: [...settlements.keys()] } },
            select: { ekatte: true, name: true },
            take: settlements.size,
        });
        for (const { ekatte, name } of names) settlements.get(ekatte)!.name = said(name);
        const inOrder = new Intl.Collator('en', { numeric: true });
        for (const s of settlements.values()) s.properties.sort((a, b) => inOrder.compare(a.cadastralId, b.cadastralId));
        const truncated = found.length > RENT_LEASE_CAP;
        for (const filing of filings) {
            const s = settlements.get(filing.ekatte)!;
            // Written only by `recordArt70Filing`, from the same type.
            const filed = filing.propertiesJson as unknown as Art70FiledProperty[];
            const said = new Map(filed.map((p) => [p.cadastralId, p.choice]));
            s.filed = {
                filingId: filing.id,
                filedOn: filing.filedOn.toISOString().slice(0, 10),
                choices: s.properties.flatMap((p) => {
                    const choice = said.get(p.cadastralId);
                    return choice ? [{ propertyId: p.propertyId, choice }] : [];
                }),
                // With contracts left unread, an имот on one of them would look removed.
                changes: truncated ? null : art70Changes(filed, s.properties),
            };
        }

        return {
            farmingYear,
            applicant: applicantOf(profile),
            settlements: [...settlements.values()].sort((a, b) => inOrder.compare(a.ekatte, b.ekatte)),
            contractsWithoutProperties,
            propertiesWithoutContract: uncontracted.map((p) => p.cadastralId).sort(inOrder.compare),
            truncated,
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
 * One землище with a choice for every имот in it. The choices have to name
 * exactly what the register holds now: a парцел added or removed since the
 * page was read would otherwise be left off, or signed for, unseen.
 */
async function chosenSettlement(ctx: RequestContext, input: Art70DocumentInput) {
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
    if ([...choices.values()].every((c) => c === 'LEAVE_OUT')) {
        throw codedBadRequest('ART70_NOTHING_CHOSEN', 'Every parcel was left out, so there is nothing to apply for.');
    }
    return { data, settlement, choices };
}

/** One землище's application, sorted by the farmer's own choices. */
export async function getArt70Document(ctx: RequestContext, input: Art70DocumentInput): Promise<Art70Document> {
    const { data, settlement, choices } = await chosenSettlement(ctx, input);
    const chosen = (choice: Art70Choice) => settlement.properties.filter((p) => choices.get(p.propertyId) === choice);
    return { farmingYear: data.farmingYear, applicant: data.applicant, settlement, wish: chosen('WISH'), notWish: chosen('NOT_WISH') };
}

/**
 * «Подадох го»: keep what the register says now as what was handed in. A second
 * one for the same year and землище is the changed application of чл. 71, and
 * takes the first one's place.
 */
export async function recordArt70Filing(ctx: RequestContext, input: Art70FilingInput): Promise<{ filingId: string }> {
    assertCanWrite(ctx);
    // For a year that begins on 1 October, from the 1 October before it.
    if (input.filedOn > farmToday() || input.filedOn < `${input.farmingYear - 1}-10-01`) {
        throw codedBadRequest('ART70_FILED_ON_INVALID', 'The day it was handed in is in the future, or before applications for that year.');
    }
    const { settlement, choices } = await chosenSettlement(ctx, input);
    const properties = settlement.properties.map((p) => filedProperty(p, choices.get(p.propertyId)!));
    return runInTenantContext(ctx, async (db) => {
        const { id } = await db.art70Filing.create({
            data: {
                tenantId: ctx.tenantId,
                farmingYear: input.farmingYear,
                ekatte: input.ekatte,
                filedOn: new Date(`${input.filedOn}T00:00:00Z`),
                propertiesJson: properties as unknown as Prisma.InputJsonValue,
            },
            select: { id: true },
        });
        await logEvent(db, ctx, {
            action: 'ART70_FILED',
            entityType: 'Art70Filing',
            entityId: id,
            details: `Marked as handed in: ${input.ekatte}, ${input.farmingYear}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Art70Filing', operation: 'created', summary: 'Marked the чл. 70 application as handed in' },
        });
        return { filingId: id };
    });
}

/** Take back a mark made by mistake. The one before it, if any, is in force again. */
export async function removeArt70Filing(ctx: RequestContext, filingId: string): Promise<{ removed: true }> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const { count } = await db.art70Filing.deleteMany({ where: { id: filingId, tenantId: ctx.tenantId } });
        if (count === 0) throw codedNotFound('ART70_FILING_NOT_FOUND', 'No such application.');
        await logEvent(db, ctx, {
            action: 'ART70_FILING_REMOVED',
            entityType: 'Art70Filing',
            entityId: filingId,
            details: 'Took back the mark that the чл. 70 application was handed in',
            detailsJson: { category: 'entity_lifecycle', entityName: 'Art70Filing', operation: 'deleted', summary: 'Took back a чл. 70 handed-in mark' },
        });
        return { removed: true };
    });
}
