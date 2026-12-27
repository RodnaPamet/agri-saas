/**
 * A spraying beside the БАБХ register (#4037; owner, 2026-12-27: warnings only).
 * What agrees and what does not is `lib/agro/register-check.ts`; this finds the
 * product in the newest complete import and says which day that import is of.
 *
 * It reopens, for a check and nothing else, the decision of 2026-10-21 that no
 * reader of the register is wanted. No product and no dose is suggested.
 *
 * @module usecases/register-check
 */
import { checkAgainstRegister, registrationNumber, type RegisterCheck, type SprayToCheck } from '@/lib/agro/register-check';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { codedNotFound } from '@/lib/errors/types';

import { assertCanRead } from '../policies/common';
import type { RequestContext } from '../types';

export interface SprayInRegister {
    /** The day the register in use was taken over. Null: none was, so nothing is checked. */
    registerOf: string | null;
    findings: RegisterCheck['findings'];
    unclear: RegisterCheck['unclear'];
}

interface Named {
    productName: string;
    pppRegistrationNo: string | null;
}

/**
 * The newest complete import, with the uses of these products and of those whose
 * names begin alike: `checkAgainstRegister` narrows them. Null: none was loaded.
 */
export async function registerFor(db: PrismaTx, products: readonly Named[]): Promise<{ of: string; check: (spray: SprayToCheck) => RegisterCheck } | null> {
    const register = await db.pppRegisterImport.findFirst({
        where: { completedAt: { not: null } },
        orderBy: { importedAt: 'desc' },
        select: { id: true, importedAt: true, cropsKnown: true },
    });
    if (!register) return null;
    const OR = products.flatMap(({ productName, pppRegistrationNo }) => {
        const number = registrationNumber(pppRegistrationNo);
        const firstWord = productName.split(/[^\p{L}\p{N}]+/u).find((word) => word.length >= 3);
        return [
            ...(number ? [{ pppRegistrationNo: { contains: number } }] : []),
            ...(firstWord ? [{ productName: { contains: firstWord, mode: 'insensitive' as const } }] : []),
        ];
    });
    const rows = OR.length === 0 ? [] : await db.pppRegisterEntry.findMany({
        where: { importId: register.id, OR },
        // guardrail-allow: unbounded — the uses of the products asked about, and the few whose name starts alike.
    });
    const uses = rows.map((use) => ({
        ...use,
        crops: register.cropsKnown ? use.crops : null,
        doseMin: use.doseMin === null ? null : Number(use.doseMin),
        doseMax: use.doseMax === null ? null : Number(use.doseMax),
    }));
    return { of: dayKeyInTz(register.importedAt, FARM_TIME_ZONE), check: (spray) => checkAgainstRegister(spray, uses) };
}

export async function checkSprayInRegister(
    ctx: RequestContext,
    spray: { itemId?: string; product?: string; number?: string; crop?: string; dose?: number; unit?: string; periodDays?: number },
): Promise<SprayInRegister> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const item = spray.itemId === undefined ? null : await db.item.findFirst({
            where: { id: spray.itemId, tenantId: ctx.tenantId, deletedAt: null },
            select: { name: true, pppRegistrationNo: true, category: true },
        });
        if (spray.itemId !== undefined && !item) throw codedNotFound('PRODUCT_NOT_FOUND', 'That product was not found.');
        const product = { productName: item?.name ?? spray.product ?? '', pppRegistrationNo: item ? item.pppRegistrationNo : spray.number ?? null };
        // A fertiliser and a seed are not in it.
        const register = item && item.category !== 'PESTICIDE' ? null : await registerFor(db, [product]);
        if (!register) return { registerOf: null, findings: [], unclear: [] };
        return {
            registerOf: register.of,
            ...register.check({
                ...product, crop: spray.crop ?? null, periodDays: spray.periodDays ?? null,
                dose: spray.dose !== undefined && spray.unit !== undefined ? { value: spray.dose, unit: spray.unit } : null,
            }),
        };
    });
}
