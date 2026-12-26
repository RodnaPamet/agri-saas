/**
 * `offer_file` — any other file of the farm, offered for download (#3900).
 * Every one is looked for under the caller's own rights before it is offered,
 * and only an app that shows it is told of it.
 */
const getLocation = jest.fn();
const listFarmDocuments = jest.fn();
const requireFeature = jest.fn();
jest.mock('@/app-layer/usecases/location', () => ({
    ...(jest.requireActual('@/app-layer/usecases/location') as object),
    getLocation: (...a: unknown[]) => getLocation(...a),
}));
jest.mock('@/app-layer/usecases/farm-documents', () => ({
    ...(jest.requireActual('@/app-layer/usecases/farm-documents') as object),
    listFarmDocuments: (...a: unknown[]) => listFarmDocuments(...a),
}));
jest.mock('@/lib/entitlements-server', () => ({
    ...(jest.requireActual('@/lib/entitlements-server') as object),
    requireFeature: (...a: unknown[]) => requireFeature(...a),
}));

import { existsSync } from 'fs';
import path from 'path';
import { buildFileOffers, FileOfferSchema, OFFERED_FILES, type OfferedFile } from '@/app-layer/ai/assistant/files';
import { emitAnswer } from '@/app-layer/ai/assistant/emit-answer';
import { offersFiles } from '@/app-layer/ai/assistant/openable-proposals';
import { runTool, toolDefs } from '@/app-layer/ai/assistant/tools';
import { requestFor } from '@/components/assistant/download-document';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('OWNER');
const NOW = new Date('2026-12-26T10:00:00Z');
const ACCESS = { farmData: true, files: true } as const;
const row = (id: string, name: string | null, purgedAt: string | null = null) => ({ id, name, purgedAt });

beforeEach(() => {
    jest.resetAllMocks();
    getLocation.mockResolvedValue({ id: 'loc_1', name: 'Север' });
    listFarmDocuments.mockResolvedValue({
        rows: [row('d1', 'Договор с Петров.pdf'), row('d2', 'Полица 2026'), row('d3', 'Договор стар', '2026-01-01'), row('d4', null)],
        truncated: false,
    });
});

describe('what is offered', () => {
    it('is a route the farm\'s own screens call', async () => {
        for (const file of OFFERED_FILES) {
            const { offers } = await buildFileOffers(ctx, { file, name: 'полица', year: 2025 }, NOW);
            const [offer] = offers;
            expect(FileOfferSchema.parse(offer)).toEqual(offer);
            const route = offer!.path.split('?')[0]!.replace('/documents/d2', '/documents/[documentId]');
            expect([file, existsSync(path.join('src/app/api/t/[tenantSlug]', route, 'route.ts'))]).toEqual([file, true]);
            expect(requestFor('acme', offer!)).toEqual([`/api/t/acme${offer!.path}`, { method: offer!.method }]);
        }
    });

    it('is for one block when it is named, read under the caller\'s rights', async () => {
        const { offers } = await buildFileOffers(ctx, { file: 'seu_pack', locationId: 'loc_1' }, NOW);
        expect(offers).toEqual([
            { kind: 'file', label: 'Файлове за СЕУ: блок „Север“', method: 'GET', path: '/agro/locations/loc_1/exports/seu', fileType: 'zip' },
        ]);
        getLocation.mockRejectedValue(new Error('Location not found'));
        await expect(buildFileOffers(ctx, { file: 'gps_pack', locationId: 'other' }, NOW)).rejects.toThrow(/not found/);
    });

    it('is this year\'s rent unless a year was said', async () => {
        const at = async (year?: number) => (await buildFileOffers(ctx, { file: 'rent_statement', year }, NOW)).offers[0]?.path;
        expect(await at()).toBe('/arenda/rent/statement?year=2026');
        expect(await at(2024)).toBe('/arenda/rent/statement?year=2024');
    });

    it('is nothing the role or the plan may not have', async () => {
        const noExport = { ...ctx, appPermissions: { ...ctx.appPermissions, reports: { ...ctx.appPermissions.reports, export: false } } };
        const exports: OfferedFile[] = ['seu_pack', 'gps_pack', 'rent_statement', 'rent_table', 'lease_report', 'year_on_farm'];
        for (const file of exports) await expect(buildFileOffers(noExport, { file }, NOW)).rejects.toMatchObject({ status: 403 });
        const noDocuments = { ...ctx, appPermissions: { ...ctx.appPermissions, documents: { ...ctx.appPermissions.documents, view: false } } };
        await expect(buildFileOffers(noDocuments, { file: 'saved_document', name: 'полица' }, NOW)).rejects.toMatchObject({ status: 403 });
        expect(listFarmDocuments).not.toHaveBeenCalled();
        requireFeature.mockRejectedValue(new Error('plan'));
        await expect(buildFileOffers(ctx, { file: 'lease_report' }, NOW)).rejects.toThrow('plan');
    });
});

describe('a saved document', () => {
    it('is found by its words, and never one whose file is gone', async () => {
        const { offers } = await buildFileOffers(ctx, { file: 'saved_document', name: 'договор' }, NOW);
        expect(offers.map(({ label, path: at }) => [label, at])).toEqual([['Договор с Петров.pdf', '/documents/d1/content']]);
        await expect(buildFileOffers(ctx, { file: 'saved_document', name: 'фактура' }, NOW)).rejects.toThrow(/No saved document/);
        await expect(buildFileOffers(ctx, { file: 'saved_document' }, NOW)).rejects.toThrow(/name/);
    });

    it('is not named to the model, and is asked about when there are many', async () => {
        const out = await runTool(ctx, 'offer_file', JSON.stringify({ file: 'saved_document', name: 'договор' }), ACCESS);
        expect(out.ok).toBe(true);
        expect(out.documents).toHaveLength(1);
        expect(out.content).not.toContain('Петров');
        listFarmDocuments.mockResolvedValue({ rows: ['a', 'b', 'c', 'd'].map((id) => row(id, `Фактура ${id}`)), truncated: false });
        const many = await runTool(ctx, 'offer_file', JSON.stringify({ file: 'saved_document', name: 'фактура' }), ACCESS);
        expect(many).toMatchObject({ ok: false, content: expect.stringContaining('4 saved documents') });
    });
});

describe('an app without the buttons', () => {
    const names = (files: boolean) => toolDefs({ farmData: true, files }).map((def) => def.name);
    it('is not told of the files', async () => {
        expect(names(true)).toContain('offer_file');
        expect(names(false)).not.toContain('offer_file');
        expect((await runTool(ctx, 'offer_file', '{"file":"seu_pack"}', { farmData: true })).ok).toBe(false);
        expect([offersFiles(null), offersFiles('several,task'), offersFiles('several, files')]).toEqual([false, false, true]);
    });

    it('still has the last ДНЕВНИК, and nothing it does not know', async () => {
        const campaign = (label: string) => ({ kind: 'farm-campaign' as const, label, campaign: '2025-2026' });
        const file = { kind: 'file' as const, label: 'Файлове за СЕУ', method: 'GET' as const, path: '/agro/exports/seu', fileType: 'zip' as const };
        const documents = [campaign('Първи'), campaign('Втори'), file];
        const event = async (severalDocuments: boolean) => {
            const sent: string[] = [];
            await emitAnswer((c) => sent.push(c), 'Готово.', { tenantId: 't1', documents, severalDocuments });
            return JSON.parse(sent[0]!.replace(/^data: /, '')) as Record<string, unknown>;
        };
        expect(await event(false)).toMatchObject({ document: campaign('Втори') });
        expect(await event(false)).not.toHaveProperty('documents');
        expect(await event(true)).toMatchObject({ document: campaign('Втори'), documents });
    });
});
