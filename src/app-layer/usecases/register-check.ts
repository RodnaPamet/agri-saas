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
import { checkAgainstRegister, registrationNumber, type RegisterCheck } from '@/lib/agro/register-check';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { runInTenantContext } from '@/lib/db-context';
import { codedNotFound } from '@/lib/errors/types';

import { assertCanRead } from '../policies/common';
import type { RequestContext } from '../types';

export interface SprayInRegister {
    /** The day the register in use was taken over. Null: none was, so nothing is checked. */
    registerOf: string | null;
    findings: RegisterCheck['findings'];
    unclear: RegisterCheck['unclear'];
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
        const register = await db.pppRegisterImport.findFirst({
            where: { completedAt: { not: null } },
            orderBy: { importedAt: 'desc' },
            select: { id: true, importedAt: true, cropsKnown: true },
        });
        // A fertiliser and a seed are not in it.
        if (!register || (item && item.category !== 'PESTICIDE')) return { registerOf: null, findings: [], unclear: [] };

        const productName = item?.name ?? spray.product ?? '';
        const pppRegistrationNo = item ? item.pppRegistrationNo : spray.number ?? null;
        const number = registrationNumber(pppRegistrationNo);
        // Wider than the answer, which `checkAgainstRegister` narrows: names are written in many ways.
        const firstWord = productName.split(/[^\p{L}\p{N}]+/u).find((word) => word.length >= 3);
        const candidates = await db.pppRegisterEntry.findMany({
            where: {
                importId: register.id,
                OR: [
                    ...(number ? [{ pppRegistrationNo: { contains: number } }] : []),
                    ...(firstWord ? [{ productName: { contains: firstWord, mode: 'insensitive' as const } }] : []),
                ],
            },
            // guardrail-allow: unbounded — one product's uses, and the few whose name starts alike.
        });
        const check = checkAgainstRegister(
            {
                productName, pppRegistrationNo, crop: spray.crop ?? null, periodDays: spray.periodDays ?? null,
                dose: spray.dose !== undefined && spray.unit !== undefined ? { value: spray.dose, unit: spray.unit } : null,
            },
            number || firstWord ? candidates.map((use) => ({
                ...use,
                crops: register.cropsKnown ? use.crops : null,
                doseMin: use.doseMin === null ? null : Number(use.doseMin),
                doseMax: use.doseMax === null ? null : Number(use.doseMax),
            })) : [],
        );
        return { registerOf: dayKeyInTz(register.importedAt, FARM_TIME_ZONE), ...check };
    });
}

