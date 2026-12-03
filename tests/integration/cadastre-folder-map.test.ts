/**
 * The КАИС OpenData folder map (#3333), against a REAL database.
 *
 * The portal is replaced by a scripted walker (the client's own walk is
 * covered with an injected fetch in `cadastre-opendata-client.test.ts`); what
 * runs for real is the job's bookkeeping:
 *   • every settlement folder the walk hands over lands in
 *     `CadastreSettlementFolder`, and the map is marked complete;
 *   • a walk that met an empty listing does NOT mark the map complete — an
 *     ЕКАТТЕ missing from an incomplete map must stay "pending", never
 *     "not published";
 *   • a resumed walk is told to skip the communes it listed recently;
 *   • `prismaFolderSource` answers from those rows.
 *
 * `CadastreSettlementFolder` / `CadastreFolderMap` are GLOBAL tables, which
 * `resetDatabase` never touches, so this file clears its own rows. The ЕКАТТЕ
 * codes and paths exist only here.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import type { PrismaClient } from '@prisma/client';
import {
    COMMUNE_REFRESH_MS,
    FOLDER_MAP_ID,
    prismaFolderSource,
    runCadastreFolderMap,
} from '@/app-layer/jobs/cadastre-folder-map';
import type { CadastreOpenDataClient, FolderWalkResult, SettlementFolder } from '@/lib/cadastre/opendata-client';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

jest.setTimeout(60_000);

const PREFIX = 'тест-3333';
const A = `${PREFIX}/област А/община А`;
const B = `${PREFIX}/област А/община Б`;
const folder = (commune: string, ekatte: string): SettlementFolder => ({
    ekatte,
    name: `с. Тест ${ekatte}`,
    path: `${commune}/с. Тест ${ekatte} (${ekatte})`,
});

/** A walker over a fixed country: commune → its settlement folders. */
function scriptedClient(country: Record<string, SettlementFolder[]>, emptyListings = 0) {
    const asked: string[] = [];
    const client = {
        async walkSettlementFolders(opts: {
            skipCommune: (communePath: string) => Promise<boolean>;
            onCommune: (communePath: string, settlements: SettlementFolder[]) => Promise<void>;
        }): Promise<FolderWalkResult> {
            const result: FolderWalkResult = { communes: 0, skipped: 0, emptyListings };
            for (const [commune, folders] of Object.entries(country)) {
                asked.push(commune);
                if (await opts.skipCommune(commune)) {
                    result.skipped++;
                    continue;
                }
                await opts.onCommune(commune, folders);
                result.communes++;
            }
            return result;
        },
    };
    return { client: client as unknown as CadastreOpenDataClient, asked };
}

describeFn('cadastre folder map — real database', () => {
    let testPrisma: PrismaClient;

    async function clear() {
        await testPrisma.cadastreSettlementFolder.deleteMany({ where: { communePath: { startsWith: PREFIX } } });
        await testPrisma.cadastreFolderMap.deleteMany({ where: { id: FOLDER_MAP_ID } });
    }

    beforeAll(async () => {
        if (!DB_AVAILABLE) return;
        testPrisma = prismaTestClient();
        await testPrisma.$connect();
    });

    beforeEach(async () => {
        if (!DB_AVAILABLE) return;
        await clear();
    });

    afterAll(async () => {
        if (!DB_AVAILABLE) return;
        try {
            await clear();
        } catch {
            /* best effort */
        }
        await testPrisma.$disconnect();
    });

    it('records every settlement folder and marks the map complete', async () => {
        const { client } = scriptedClient({
            [A]: [folder(A, '93331'), folder(A, '93332')],
            [B]: [folder(B, '93333')],
        });
        const result = await runCadastreFolderMap({}, { client });
        expect(result).toMatchObject({ communes: 2, skipped: 0, emptyListings: 0, settlements: 3, completed: true });

        const rows = await testPrisma.cadastreSettlementFolder.findMany({
            where: { communePath: { startsWith: PREFIX } },
            orderBy: { ekatte: 'asc' },
        });
        expect(rows.map((r) => [r.ekatte, r.communePath, r.path])).toEqual([
            ['93331', A, folder(A, '93331').path],
            ['93332', A, folder(A, '93332').path],
            ['93333', B, folder(B, '93333').path],
        ]);

        const source = prismaFolderSource();
        expect(await source.find('93332')).toBe(folder(A, '93332').path);
        expect(await source.find('93339')).toBeNull();
        expect(await source.isComplete()).toBe(true);
    });

    it('a walk that met an empty listing leaves the map INCOMPLETE', async () => {
        const { client } = scriptedClient({ [A]: [folder(A, '93331')] }, 1);
        const result = await runCadastreFolderMap({}, { client });
        expect(result.completed).toBe(false);
        // The folder it did find is usable; a missing one stays undecided.
        const source = prismaFolderSource();
        expect(await source.find('93331')).toBe(folder(A, '93331').path);
        expect(await source.isComplete()).toBe(false);
    });

    it('a resumed walk skips communes listed recently, and re-lists stale ones', async () => {
        const now = Date.now();
        await testPrisma.cadastreSettlementFolder.createMany({
            data: [
                { ...folder(A, '93331'), communePath: A, listedAt: new Date(now - 60_000) },
                { ...folder(B, '93333'), communePath: B, listedAt: new Date(now - COMMUNE_REFRESH_MS - 60_000) },
            ],
        });
        const { client } = scriptedClient({
            [A]: [folder(A, '93331')],
            [B]: [folder(B, '93333'), folder(B, '93334')],
        });
        const result = await runCadastreFolderMap({}, { client });
        expect(result).toMatchObject({ communes: 1, skipped: 1, settlements: 2, completed: true });
        expect(await prismaFolderSource().find('93334')).toBe(folder(B, '93334').path);
        const relisted = await testPrisma.cadastreSettlementFolder.findUniqueOrThrow({ where: { ekatte: '93333' } });
        expect(relisted.listedAt.getTime()).toBeGreaterThan(now - 60_000);
    });

    it('a walk the portal cuts short keeps what it listed and does not mark the map complete', async () => {
        const client = {
            async walkSettlementFolders(opts: {
                onCommune: (communePath: string, settlements: SettlementFolder[]) => Promise<void>;
            }) {
                await opts.onCommune(A, [folder(A, '93331')]);
                const { CadastreOpenDataError } = await import('@/lib/cadastre/opendata-client');
                throw new CadastreOpenDataError('OpenData Read returned 403 (rate limited)', 'rate_limited');
            },
        } as unknown as CadastreOpenDataClient;
        await expect(runCadastreFolderMap({}, { client })).rejects.toMatchObject({ code: 'rate_limited' });
        expect(await prismaFolderSource().find('93331')).toBe(folder(A, '93331').path);
        expect(await prismaFolderSource().isComplete()).toBe(false);
    });
});
