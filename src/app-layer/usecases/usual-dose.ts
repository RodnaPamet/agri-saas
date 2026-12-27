/**
 * What the farm has used a product at before (#3901): a voice hears «двеста» for
 * «двайсет», and a hand adds a nought. The assistant asks about a dose that is
 * many times away from it.
 *
 * The farm's own records and not a label: the label's range is not known for
 * every product, and what this farmer does is what they would notice.
 *
 * @module usecases/usual-dose
 */
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { doseRate, isFarFrom } from '@/lib/agro/dose-rate';
import { runInTenantContext } from '@/lib/db-context';

import { assertCanRead } from '../policies/common';
import type { RequestContext } from '../types';

/** Treatments: enough to tell the usual from one odd record. */
const LOOK_BACK = 5;
/** Their parcels: one treatment is a line for each. */
const LINES = 200;

export interface UnusualDose {
    /** «20 мл/дка», the middle one of the last records. */
    readonly usual: string;
    /** The last day of it. */
    readonly on: string;
}

/** The farm's usual dose, only when this one is far from it. */
export async function unusualDose(
    ctx: RequestContext,
    dose: { product: string; value: number; unit: string },
): Promise<UnusualDose | null> {
    assertCanRead(ctx);
    const said = doseRate(dose.value, dose.unit);
    const name = dose.product.trim();
    if (said === null || name === '') return null;
    const lines = await runInTenantContext(ctx, (db) =>
        db.operationParcel.findMany({
            where: {
                tenantId: ctx.tenantId,
                status: 'DONE',
                completedAt: { not: null },
                task: { deletedAt: null },
                product: { name: { equals: name, mode: 'insensitive' } },
            },
            orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
            take: LINES,
            select: { taskId: true, doseValue: true, completedAt: true, doseUnit: { select: { key: true, symbol: true } } },
        }),
    );
    const ofTask = new Map(lines.map((line) => [line.taskId, line]));
    const before = [...ofTask.values()].slice(0, LOOK_BACK).flatMap((line) => {
        const value = Number(line.doseValue);
        const rate = line.doseUnit && doseRate(value, line.doseUnit.key);
        return rate && rate.of === said.of ? [{ rate, value, symbol: line.doseUnit!.symbol, at: line.completedAt! }] : [];
    });
    const middle = [...before].sort((a, b) => a.rate.perDecare - b.rate.perDecare)[Math.floor(before.length / 2)];
    if (middle === undefined || !isFarFrom(said, middle.rate)) return null;
    // One like it among them, and it is not strange for this farm.
    if (before.some((one) => isFarFrom(said, one.rate) === false)) return null;
    return { usual: `${middle.value} ${middle.symbol}`, on: dayKeyInTz(middle.at, FARM_TIME_ZONE) };
}
