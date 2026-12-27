/**
 * The products of the БАБХ register, to be found while their name is typed
 * (#4037; owner, 2026-12-27). The whole list at once, about 800 names, so that a
 * phone matches every letter by itself and without a signal.
 *
 * Active ones only: a withdrawn product is never offered (owner, 2026-10-21).
 *
 * @module usecases/register-products
 */
import type { RegisterProduct } from '@/lib/agro/register-names';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { runInTenantContext } from '@/lib/db-context';

import { assertCanRead } from '../policies/common';
import type { RequestContext } from '../types';

export async function listRegisterProducts(ctx: RequestContext): Promise<{ registerOf: string | null; products: RegisterProduct[] }> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const register = await db.pppRegisterImport.findFirst({
            where: { completedAt: { not: null } },
            orderBy: { importedAt: 'desc' },
            select: { id: true, importedAt: true },
        });
        if (!register) return { registerOf: null, products: [] };
        const rows = await db.pppRegisterEntry.findMany({
            where: { importId: register.id, withdrawn: false, pppRegistrationNo: { not: null } },
            distinct: ['productName', 'pppRegistrationNo'],
            select: { productName: true, pppRegistrationNo: true },
            orderBy: [{ productName: 'asc' }, { pppRegistrationNo: 'desc' }],
            // guardrail-allow: unbounded — the national list, once; a cut would hide a product.
        });
        const products = new Map<string, RegisterProduct>();
        for (const row of rows) {
            const number = row.pppRegistrationNo!.split('/')[0]!.replace(/\s*[–—-]\s*/g, '-').trim();
            // «ЛАМША ВГ/АДАЛАМ ВГ» is one authorisation under several names, and each is typed.
            for (const name of row.productName.split('/').map((part) => part.replace(/\s+/g, ' ').trim()).filter((part) => part.length > 2)) {
                // Its newest edition comes first.
                if (!products.has(name)) products.set(name, { name, number });
            }
        }
        return { registerOf: dayKeyInTz(register.importedAt, FARM_TIME_ZONE), products: [...products.values()] };
    });
}
