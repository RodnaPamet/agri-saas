/**
 * The other files the assistant may OFFER (#3900): what the farm's own screens
 * let a person download, besides the ДНЕВНИК (`documents.ts`).
 *
 * The same rules. Nothing is made and nothing is written here: the app calls
 * the file's own route when the person taps, under their own session, and that
 * route asks for its rights again. The model names a file of this list and
 * never an address. What it names is looked for with a read under the caller's
 * context, and a file their role or plan may not have is not offered.
 *
 * Not here on purpose: the archive of a person's own account and the export of
 * the whole farm. Those open their screen, where what they hold is said first.
 */
import { z } from 'zod';

import { matching } from '@/app-layer/ai/assistant/open-screen';
import { assertCanExport, assertNotWithheld } from '@/app-layer/policies/common';
import { listFarmDocuments } from '@/app-layer/usecases/farm-documents';
import { getLocation } from '@/app-layer/usecases/location';
import type { RequestContext } from '@/app-layer/types';
import { FEATURES } from '@/lib/entitlements';
import { requireFeature } from '@/lib/entitlements-server';
import { forbidden } from '@/lib/errors/types';

export const OFFERED_FILES = [
    'seu_pack', 'gps_pack', 'rent_statement', 'rent_table', 'lease_report', 'year_on_farm', 'saved_document',
] as const;
export type OfferedFile = (typeof OFFERED_FILES)[number];

/** What the model may send. `.strict()`: an unknown field is a refusal. */
export const OfferFileArgs = z
    .object({
        file: z.enum(OFFERED_FILES),
        locationId: z.string().min(1).max(64).optional(),
        year: z.number().int().min(1990).max(2100).optional(),
        name: z.string().min(1).max(200).optional(),
    })
    .strict();
export type OfferFileArgsT = z.infer<typeof OfferFileArgs>;

/** A file as it rides the `answer` event: `path` is under the farm's own address. */
export const FileOfferSchema = z
    .object({
        kind: z.literal('file'),
        label: z.string().min(1),
        method: z.enum(['GET', 'POST']),
        path: z.string().regex(/^\/[A-Za-z0-9/_-]+(\?[A-Za-z0-9=&%_-]+)?$/),
        fileType: z.enum(['pdf', 'zip', 'csv', 'other']),
    })
    .strict();
export type FileOffer = z.infer<typeof FileOfferSchema>;

/** Saved documents with the same words in their name: more is a question, not a list. */
const MOST_DOCUMENTS = 3;

const get = (label: string, path: string, fileType: FileOffer['fileType']): FileOffer => ({ kind: 'file', label, method: 'GET', path, fileType });

/**
 * The offers, and what the model is told of them. A saved document's name can
 * be a person's, so the model is told that it was found and not what it is
 * called: it already has the words that were asked for.
 */
export async function buildFileOffers(
    ctx: RequestContext,
    args: OfferFileArgsT,
    now: Date = new Date(),
): Promise<{ offers: FileOffer[]; said: string }> {
    if (args.file === 'saved_document') return savedDocuments(ctx, args.name);

    assertCanExport(ctx);
    const year = args.year ?? now.getUTCFullYear();
    const block = args.locationId ? await getLocation(ctx, args.locationId) : null;
    const place = block ? `блок „${block.name}“` : 'цялото стопанство';
    const pack = (what: 'seu' | 'terminal') =>
        block ? `/agro/locations/${encodeURIComponent(block.id)}/exports/${what}` : `/agro/exports/${what}`;
    const one = (offer: FileOffer) => ({ offers: [offer], said: offer.label });

    switch (args.file) {
        case 'seu_pack':
            return one(get(`Файлове за СЕУ: ${place}`, pack('seu'), 'zip'));
        case 'gps_pack':
            return one(get(`Файлове за GPS: ${place}`, pack('terminal'), 'zip'));
        case 'rent_statement':
            await requireFeature(ctx.tenantId, FEATURES.PDF_EXPORTS);
            return one(get(`Ведомост за рентата за ${year} г.`, `/arenda/rent/statement?year=${year}`, 'pdf'));
        case 'rent_table':
            return one(get(`Таблица с рентата за ${year} г.`, `/arenda/rent?format=csv&year=${year}`, 'csv'));
        case 'lease_report':
            assertNotWithheld(ctx, 'reports.view');
            await requireFeature(ctx.tenantId, FEATURES.PDF_EXPORTS);
            return one(get('Справка за договорите за земя', '/reports/rent-roll?format=pdf', 'pdf'));
        case 'year_on_farm':
            assertNotWithheld(ctx, 'reports.view');
            return one({ ...get('Годината на стопанството', '/reports/year-on-farm', 'pdf'), method: 'POST' });
    }
}

async function savedDocuments(ctx: RequestContext, name: string | undefined): Promise<{ offers: FileOffer[]; said: string }> {
    if (!ctx.appPermissions.documents.view) throw forbidden('«Документи» is switched off for this person\'s role.');
    if (!name) throw new Error('saved_document needs `name`: words from the document\'s name. Ask for them.');
    const { rows } = await listFarmDocuments(ctx);
    // One whose file is gone keeps its row, and has nothing to download.
    const kept = rows.flatMap((row) => (row.name && row.purgedAt === null ? [{ id: row.id, name: row.name }] : []));
    const found = matching(kept, name);
    if (found.length === 0) throw new Error('No saved document has those words in its name. Say so, and that «Документи» shows them all.');
    if (found.length > MOST_DOCUMENTS) {
        throw new Error(`${found.length} saved documents have those words in their name. Ask for more of the name.`);
    }
    return {
        offers: found.map((row) => get(row.name, `/documents/${encodeURIComponent(row.id)}/content`, 'other')),
        said: found.length === 1 ? 'the saved document with those words in its name' : `${found.length} saved documents with those words in their name`,
    };
}
