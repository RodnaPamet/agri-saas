/**
 * Writing the БАБХ register, for the operator's upload and for `dist/seed.mjs
 * ppp-register` alike (#4037): one set of checks, one way in.
 */
import { Prisma } from '@prisma/client';

import { badRequest } from '@/lib/errors/types';

import type { ParsedPppRegister } from './ppp-register-parse';

/**
 * Rows per `createMany`. The real register is ~4000 rows, so this is four
 * statements rather than one of 4000 parameters or 4000 of one.
 */
export const ENTRY_INSERT_CHUNK = 1000;

/**
 * Longest a single parsed cell may be.
 *
 * Not a storage limit — the columns are `TEXT`. It is a MIS-BINDING detector:
 * the realistic way this parser goes wrong is binding `productName` to a notes
 * or conditions-of-use column, and the tell is values hundreds of characters
 * long. Refusing names the row, which is a far better failure than a register
 * whose product names are paragraphs.
 */
export const MAX_CELL_LENGTH = 300;
/** The crop's cell of БАБХ's own export is prose by design. */
export const MAX_CROP_PROSE_LENGTH = 6000;

/** Most pests one row may list before the cell is more likely prose. */
export const MAX_PESTS_PER_ENTRY = 60;

/** A dose bound as a Prisma Decimal, or null. */
function dose(value: number | null): Prisma.Decimal | null {
    return value === null ? null : new Prisma.Decimal(value);
}

/**
 * Refuse a parse whose values say the columns were bound wrong.
 *
 * Checked before anything is written, and it refuses the WHOLE import rather
 * than dropping the offending rows. A national register is used as a unit: a
 * version with an arbitrary subset silently missing is worse than no new
 * version at all, because a miss reads as "nothing is approved for this crop".
 */
export function assertPlausible(parsed: ParsedPppRegister): void {
    for (const e of parsed.entries) {
        const longest = Math.max(
            parsed.cropIsProse && e.crop.length <= MAX_CROP_PROSE_LENGTH ? 0 : e.crop.length,
            e.productName.length,
            e.pppRegistrationNo?.length ?? 0,
            e.doseUnit?.length ?? 0,
        );
        if (longest > MAX_CELL_LENGTH) {
            throw badRequest(
                `A cell is ${longest} characters long, which almost always means a column was ` +
                    `bound to the wrong field. Row: crop=${JSON.stringify(e.crop.slice(0, 60))}, ` +
                    `product=${JSON.stringify(e.productName.slice(0, 60))}. ` +
                    `Headers bound: ${parsed.headers.join(' | ')}.`,
            );
        }
        if (e.pests.length > MAX_PESTS_PER_ENTRY) {
            throw badRequest(
                `A row lists ${e.pests.length} pests, over the limit of ${MAX_PESTS_PER_ENTRY} — ` +
                    `the pest column is more likely bound to prose. ` +
                    `Row: ${JSON.stringify(e.productName.slice(0, 60))}.`,
            );
        }
    }
}

type Writer = Pick<Prisma.TransactionClient, 'pppRegisterImport' | 'pppRegisterEntry'>;

/** The import and its rows, live from its last statement on. In a transaction of the caller's. */
export async function writePppRegister(
    db: Writer,
    { parsed, sourceName, importedById }: { parsed: ParsedPppRegister; sourceName: string; importedById: string },
): Promise<{ id: string }> {
    const created = await db.pppRegisterImport.create({
        data: {
            importedById,
            sourceName,
            entryCount: parsed.entries.length,
            cropsKnown: parsed.entries.every((e) => Array.isArray(e.crops)),
            // completedAt stays NULL until every entry is in. See the
            // schema comment: this is what keeps a half-written import
            // from becoming the live register.
        },
        select: { id: true },
    });

    for (let i = 0; i < parsed.entries.length; i += ENTRY_INSERT_CHUNK) {
        const chunk = parsed.entries.slice(i, i + ENTRY_INSERT_CHUNK);
        await db.pppRegisterEntry.createMany({
            data: chunk.map((e) => ({
                importId: created.id,
                crop: e.crop,
                crops: e.crops ?? [],
                productName: e.productName,
                pppRegistrationNo: e.pppRegistrationNo,
                pests: e.pests,
                doseMin: dose(e.doseMin),
                doseMax: dose(e.doseMax),
                doseUnit: e.doseUnit,
                quarantinePeriodDays: e.quarantinePeriodDays,
                withdrawn: e.withdrawn,
            })),
        });
    }

    // LAST. Everything above stays invisible to any read until this
    // line — see the module docblock on why the property is kept.
    await db.pppRegisterImport.update({
        where: { id: created.id },
        data: { completedAt: new Date() },
    });
    return created;
}
