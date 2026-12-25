/**
 * Which lines of a paper are in «Разходи» already (#3899).
 *
 * One purchase can come as two papers: the invoice, read into expenses, and
 * the delivery note, whose deliveries can record the purchase too. Read twice,
 * it was counted twice. The same total on the same day is taken for the same
 * purchase, each recorded expense for one line at most.
 *
 * It is a hint for the person and refuses nothing: two purchases can cost the
 * same. A total with VAT on one paper and without it on the other is not found.
 *
 * @module app-layer/usecases/already-in-costs
 */
import { CostEntryRepository } from '@/app-layer/repositories/CostEntryRepository';
import { isModuleAvailable } from '@/app-layer/usecases/modules';
import type { RequestContext } from '@/app-layer/types';
import { runInTenantContext } from '@/lib/db-context';

export interface PaperLine {
    /** `YYYY-MM-DD`, when the paper has one. */
    readonly day: string | undefined;
    /** Euro, for the whole line. */
    readonly total: number | undefined;
}

const cents = (amount: number) => Math.round(amount * 100);
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The positions of the lines that are there already. */
export async function alreadyInCosts(ctx: RequestContext, lines: readonly PaperLine[]): Promise<number[]> {
    const days = [...new Set(lines.flatMap(({ day, total }) => (day && DAY.test(day) && total ? [day] : [])))];
    if (days.length === 0 || !(await isModuleAvailable(ctx, 'GRAIN'))) return [];
    const recorded = await runInTenantContext(ctx, (db) => CostEntryRepository.amountsOnDays(db, ctx, days));
    const left = recorded.map((entry) => `${entry.day} ${cents(entry.amount)}`);
    return lines.flatMap(({ day, total }, position) => {
        const at = total ? left.indexOf(`${day} ${cents(total)}`) : -1;
        if (at === -1) return [];
        left.splice(at, 1);
        return [position];
    });
}
