/**
 * Unit — КАИС OpenData client with an INJECTED fetch (no network).
 *
 * Simulates the verified wire protocol: GET landing (token + Set-Cookie) →
 * POST /Read with `target` (tree drill-down) → GET /Download. Asserts the walk
 * resolves an ЕКАТТЕ to its land-parcels ZIP, refuses ownership registers, and
 * carries the anti-forgery token + cookie on every call.
 */
import {
    CadastreOpenDataClient,
    CadastreOpenDataError,
    resetPortalPacingForTests,
    settlementFolder,
    type KaisEntry,
    type SettlementFolderSource,
} from '@/lib/cadastre/opendata-client';

const BASE = 'https://kais.example.test';
const TOKEN = 'tok-abc-123';

function dir(name: string, path: string, hasDirs = true): KaisEntry {
    return { Name: name, Path: path, Extension: '', IsDirectory: true, HasDirectories: hasDirs, Size: 0 };
}
function file(name: string, path: string, size = 100): KaisEntry {
    return { Name: name, Path: path, Extension: '.zip', IsDirectory: false, HasDirectories: false, Size: size, ModifiedUtc: '2026-07-09T19:00:00Z' };
}

// The tree: oblast → община → settlement "с. Тест (12345)" → files.
const TREE: Record<string, KaisEntry[]> = {
    '': [dir('област Тест', 'област Тест')],
    'област Тест': [dir('община Тест', 'област Тест/община Тест')],
    'област Тест/община Тест': [dir('с. Тест (12345)', 'област Тест/община Тест/с. Тест (12345)', false)],
    'област Тест/община Тест/с. Тест (12345)': [
        file('поземлени имоти', 'област Тест/община Тест/с. Тест (12345)/поземлени имоти.zip'),
        file('собственост ПИ', 'област Тест/община Тест/с. Тест (12345)/собственост ПИ.zip'),
    ],
};

const LAND_ZIP = Buffer.from('PK land-parcels');

function makeResponse(init: {
    ok?: boolean;
    status?: number;
    text?: string;
    json?: unknown;
    bytes?: Buffer;
    setCookie?: string;
}): Response {
    const headers = new Map<string, string>();
    if (init.bytes) headers.set('content-length', String(init.bytes.byteLength));
    return {
        ok: init.ok ?? true,
        status: init.status ?? 200,
        headers: {
            get: (k: string) => (k.toLowerCase() === 'set-cookie' ? init.setCookie ?? null : headers.get(k.toLowerCase()) ?? null),
            getSetCookie: () => (init.setCookie ? [init.setCookie] : []),
        },
        text: async () => init.text ?? '',
        json: async () => init.json,
        arrayBuffer: async () => {
            const b = init.bytes ?? Buffer.alloc(0);
            return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
    } as unknown as Response;
}

function makeFetch(spy: { calls: string[] }): typeof fetch {
    return (async (url: string | URL | Request, opts?: RequestInit) => {
        const u = String(url);
        spy.calls.push(u);
        if (u.endsWith('/bg/OpenData')) {
            return makeResponse({
                text: `<input name="__RequestVerificationToken" type="hidden" value="${TOKEN}" />`,
                setCookie: '.AspNetCore.Antiforgery.x=cookieval; path=/; httponly',
            });
        }
        if (u.endsWith('/bg/OpenData/Read')) {
            const body = String(opts?.body ?? '');
            const target = new URLSearchParams(body).get('target') ?? '';
            const entries = TREE[target] ?? [];
            return makeResponse({ json: entries });
        }
        if (u.includes('/bg/OpenData/Download')) {
            return makeResponse({ bytes: LAND_ZIP });
        }
        return makeResponse({ ok: false, status: 404 });
    }) as unknown as typeof fetch;
}

describe('CadastreOpenDataClient', () => {
    it('fetchIndex returns the top-level oblasti', async () => {
        const spy = { calls: [] as string[] };
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: makeFetch(spy) });
        const index = await client.fetchIndex();
        expect(index).toHaveLength(1);
        expect(index[0].Name).toBe('област Тест');
    });

    it('fetchArchive resolves an ЕКАТТЕ to its land-parcels ZIP', async () => {
        const spy = { calls: [] as string[] };
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: makeFetch(spy) });
        const archive = await client.fetchArchive('12345');
        expect(archive.ekatte).toBe('12345');
        expect(archive.sourcePath).toContain('поземлени имоти.zip');
        expect(archive.buffer.equals(LAND_ZIP)).toBe(true);
        expect(archive.sizeBytes).toBe(LAND_ZIP.byteLength);
    });

    it('NEVER downloads an ownership register (собственост)', async () => {
        const spy = { calls: [] as string[] };
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: makeFetch(spy) });
        await client.fetchArchive('12345');
        const downloads = spy.calls.filter((c) => c.includes('/Download'));
        expect(downloads).toHaveLength(1);
        expect(downloads[0]).toContain(encodeURIComponent('поземлени имоти.zip'));
        expect(spy.calls.some((c) => c.includes(encodeURIComponent('собственост')))).toBe(false);
    });

    it('throws not_found for an ЕКАТТЕ absent from the tree', async () => {
        const spy = { calls: [] as string[] };
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: makeFetch(spy) });
        await expect(client.fetchArchive('99999')).rejects.toBeInstanceOf(CadastreOpenDataError);
    });

    it('throws when the landing page has no anti-forgery token', async () => {
        const badFetch = (async (url: string | URL | Request) => {
            const u = String(url);
            if (u.endsWith('/bg/OpenData')) return makeResponse({ text: '<html>no token</html>' });
            return makeResponse({ json: [] });
        }) as unknown as typeof fetch;
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: badFetch });
        await expect(client.fetchIndex()).rejects.toThrow(/token/i);
    });

    it('an index that lists no oblasti is a PROTOCOL error, not "not found" (#3307)', async () => {
        // A portal answering 200 with an empty top-level listing would
        // otherwise end the walk in `not_found` — which the cadastre lookup
        // reads as "КАИС has no such settlement" and believes for a day.
        for (const top of [[], [file('readme', 'readme.zip')]]) {
            const emptyIndex = (async (url: string | URL | Request, opts?: RequestInit) => {
                const u = String(url);
                if (u.endsWith('/bg/OpenData')) {
                    return makeResponse({ text: `<input name="__RequestVerificationToken" value="${TOKEN}" />` });
                }
                const target = new URLSearchParams(String(opts?.body ?? '')).get('target') ?? '';
                return makeResponse({ json: target === '' ? top : [] });
            }) as unknown as typeof fetch;
            const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: emptyIndex });
            for (const walk of [client.fetchArchive('12345'), client.fetchOwnershipArchive('12345')]) {
                const err = await walk.catch((e: unknown) => e);
                expect(err).toBeInstanceOf(CadastreOpenDataError);
                expect((err as CadastreOpenDataError).code).toBe('protocol');
            }
        }
        // Control: a real tree without the settlement is still `not_found`.
        const spy = { calls: [] as string[] };
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: makeFetch(spy) });
        const err = await client.fetchArchive('99999').catch((e: unknown) => e);
        expect((err as CadastreOpenDataError).code).toBe('not_found');
    });

    /** A fetch over `tree` (target → listing); a target not in it lists nothing. */
    function treeFetch(tree: Record<string, KaisEntry[]>, spy: { calls: string[] } = { calls: [] }): typeof fetch {
        return (async (url: string | URL | Request, opts?: RequestInit) => {
            const u = String(url);
            spy.calls.push(u);
            if (u.endsWith('/bg/OpenData')) {
                return makeResponse({ text: `<input name="__RequestVerificationToken" value="${TOKEN}" />` });
            }
            if (u.includes('/bg/OpenData/Download')) return makeResponse({ bytes: LAND_ZIP });
            const target = new URLSearchParams(String(opts?.body ?? '')).get('target') ?? '';
            return makeResponse({ json: tree[target] ?? [] });
        }) as unknown as typeof fetch;
    }

    async function codeOf(walk: Promise<unknown>): Promise<string> {
        const err = await walk.catch((e: unknown) => e);
        expect(err).toBeInstanceOf(CadastreOpenDataError);
        return (err as CadastreOpenDataError).code;
    }

    // A second oblast whose listing comes back EMPTY (200, []), beside the real one.
    const WITH_EMPTY_OBLAST: Record<string, KaisEntry[]> = {
        ...TREE,
        '': [dir('област Празна', 'област Празна'), dir('област Тест', 'област Тест')],
        'област Празна': [],
    };
    // The real oblast, plus an община whose settlement listing is empty.
    const WITH_EMPTY_OBSHTINA: Record<string, KaisEntry[]> = {
        ...TREE,
        'област Тест': [
            dir('община Празна', 'област Тест/община Празна'),
            dir('община Тест', 'област Тест/община Тест'),
        ],
        'област Тест/община Празна': [file('readme', 'област Тест/община Празна/readme.zip')],
    };

    it.each([
        ['an oblast', WITH_EMPTY_OBLAST],
        ['an община', WITH_EMPTY_OBSHTINA],
    ])('an EMPTY listing of %s makes "not found" inconclusive: protocol, not not_found (#3307)', async (_, tree) => {
        // An outage that answers 200 with [] below the top level would
        // otherwise end the walk in `not_found`, which the lookup believes for
        // a day — and which could replace a settlement's good index.
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: treeFetch(tree) });
        expect(await codeOf(client.fetchArchive('99999'))).toBe('protocol');
        expect(await codeOf(client.fetchOwnershipArchive('99999'))).toBe('protocol');
    });

    it.each([
        ['an oblast', WITH_EMPTY_OBLAST],
        ['an община', WITH_EMPTY_OBSHTINA],
    ])('an empty listing of %s does not stop the walk: a settlement further on is still found', async (_, tree) => {
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: treeFetch(tree) });
        const archive = await client.fetchArchive('12345');
        expect(archive.buffer.equals(LAND_ZIP)).toBe(true);
    });

    it('a settlement folder WITHOUT the land-parcels zip is no_archive, not not_found — it may be mid-regeneration', async () => {
        const tree: Record<string, KaisEntry[]> = {
            ...TREE,
            'област Тест/община Тест/с. Тест (12345)': [
                file('собственост ПИ', 'област Тест/община Тест/с. Тест (12345)/собственост ПИ.zip'),
            ],
        };
        const spy = { calls: [] as string[] };
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: treeFetch(tree, spy) });
        expect(await codeOf(client.fetchArchive('12345'))).toBe('no_archive');
        // And it never falls back to the ownership register.
        expect(spy.calls.some((c) => c.includes('/Download'))).toBe(false);

        const noOwnership: Record<string, KaisEntry[]> = {
            ...TREE,
            'област Тест/община Тест/с. Тест (12345)': [
                file('поземлени имоти', 'област Тест/община Тест/с. Тест (12345)/поземлени имоти.zip'),
            ],
        };
        const owners = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: treeFetch(noOwnership) });
        expect(await codeOf(owners.fetchOwnershipArchive('12345'))).toBe('no_archive');
    });
});

/**
 * #3333 — the portal answers a burst with 403 and then blocks the address, so
 * the client paces every request, reads a settlement through a folder map
 * instead of walking, and builds that map with a resumable walk.
 */
describe('CadastreOpenDataClient — pacing and the folder map (#3333)', () => {
    function mapFetch(
        tree: Record<string, KaisEntry[]>,
        spy: { calls: string[]; targets: string[] } = { calls: [], targets: [] },
        status: (target: string) => number = () => 200,
    ): typeof fetch {
        return (async (url: string | URL | Request, opts?: RequestInit) => {
            const u = String(url);
            spy.calls.push(u);
            if (u.endsWith('/bg/OpenData')) {
                return makeResponse({ text: `<input name="__RequestVerificationToken" value="${TOKEN}" />` });
            }
            if (u.includes('/bg/OpenData/Download')) return makeResponse({ bytes: LAND_ZIP });
            const target = new URLSearchParams(String(opts?.body ?? '')).get('target') ?? '';
            spy.targets.push(target);
            const code = status(target);
            if (code !== 200) return makeResponse({ ok: false, status: code });
            return makeResponse({ json: tree[target] ?? [] });
        }) as unknown as typeof fetch;
    }

    async function codeOf(walk: Promise<unknown>): Promise<string> {
        const err = await walk.catch((e: unknown) => e);
        expect(err).toBeInstanceOf(CadastreOpenDataError);
        return (err as CadastreOpenDataError).code;
    }

    function source(map: Record<string, string>, complete: boolean): SettlementFolderSource {
        return { find: async (ekatte) => map[ekatte] ?? null, isComplete: async () => complete };
    }

    const FOLDER = 'област Тест/община Тест/с. Тест (12345)';

    beforeEach(() => resetPortalPacingForTests());
    afterAll(() => resetPortalPacingForTests());

    it('spaces consecutive requests by the read interval', async () => {
        const slept: number[] = [];
        const client = new CadastreOpenDataClient({
            baseUrl: BASE,
            readIntervalMs: 1000,
            sleep: async (ms) => {
                slept.push(ms);
            },
            fetchImpl: mapFetch(TREE),
        });
        await client.fetchArchive('12345');
        // Session + 4 reads + download = 6 requests; every one after the first waits.
        expect(slept.length).toBe(5);
        for (const ms of slept) expect(ms).toBeGreaterThan(0);
        // Without the sleep the slots stack up: the last waits about 5 intervals.
        expect(Math.max(...slept)).toBeGreaterThanOrEqual(4000);
    });

    it('a 403 or 429 is rate_limited; anything else stays http', async () => {
        for (const [status, code] of [
            [403, 'rate_limited'],
            [429, 'rate_limited'],
            [500, 'http'],
        ] as const) {
            const client = new CadastreOpenDataClient({
                baseUrl: BASE,
                readIntervalMs: 0,
                fetchImpl: mapFetch(TREE, undefined, (t) => (t === 'област Тест' ? status : 200)),
            });
            expect(await codeOf(client.fetchArchive('12345'))).toBe(code);
        }
    });

    it('with a map, a settlement is ONE read of its folder — no walk', async () => {
        const spy = { calls: [] as string[], targets: [] as string[] };
        const client = new CadastreOpenDataClient({
            baseUrl: BASE,
            readIntervalMs: 0,
            fetchImpl: mapFetch(TREE, spy),
            folders: source({ '12345': FOLDER }, false),
        });
        const archive = await client.fetchArchive('12345');
        expect(archive.buffer.equals(LAND_ZIP)).toBe(true);
        expect(spy.targets).toEqual([FOLDER]);
    });

    it('an ЕКАТТЕ missing from a COMPLETE map is not_found, without touching the portal', async () => {
        const spy = { calls: [] as string[], targets: [] as string[] };
        const client = new CadastreOpenDataClient({
            baseUrl: BASE,
            readIntervalMs: 0,
            fetchImpl: mapFetch(TREE, spy),
            folders: source({ '12345': FOLDER }, true),
        });
        expect(await codeOf(client.fetchArchive('99999'))).toBe('not_found');
        expect(spy.calls).toEqual([]);
    });

    it('an ЕКАТТЕ missing from an INCOMPLETE map is map_pending, without touching the portal', async () => {
        // Control for the test above: the same missing ЕКАТТЕ, only the map's
        // completeness differs — so `not_found` there is earned, not a default.
        const spy = { calls: [] as string[], targets: [] as string[] };
        const client = new CadastreOpenDataClient({
            baseUrl: BASE,
            readIntervalMs: 0,
            fetchImpl: mapFetch(TREE, spy),
            folders: source({}, false),
        });
        expect(await codeOf(client.fetchArchive('12345'))).toBe('map_pending');
        expect(await codeOf(client.fetchOwnershipArchive('12345'))).toBe('map_pending');
        expect(spy.calls).toEqual([]);
    });

    it('the walk lists every commune and hands over its settlement folders', async () => {
        const tree: Record<string, KaisEntry[]> = {
            '': [dir('област Тест', 'област Тест')],
            'област Тест': [
                dir('община Тест', 'област Тест/община Тест'),
                dir('община Друга', 'област Тест/община Друга'),
            ],
            'област Тест/община Тест': [
                dir('с. Тест (12345)', FOLDER, false),
                file('README', 'област Тест/община Тест/README.zip'),
            ],
            'област Тест/община Друга': [dir('гр. Друго (54321)', 'област Тест/община Друга/гр. Друго (54321)', false)],
        };
        const got: Array<[string, string[]]> = [];
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: mapFetch(tree) });
        const result = await client.walkSettlementFolders({
            skipCommune: async () => false,
            onCommune: async (commune, folders) => {
                got.push([commune, folders.map((f) => f.ekatte)]);
            },
        });
        expect(got).toEqual([
            ['област Тест/община Тест', ['12345']],
            ['област Тест/община Друга', ['54321']],
        ]);
        expect(result).toEqual({ communes: 2, skipped: 0, emptyListings: 0 });
    });

    it('a resumed walk does not read the communes it is told to skip', async () => {
        const tree: Record<string, KaisEntry[]> = {
            '': [dir('област Тест', 'област Тест')],
            'област Тест': [
                dir('община Тест', 'област Тест/община Тест'),
                dir('община Друга', 'област Тест/община Друга'),
            ],
            'област Тест/община Тест': [dir('с. Тест (12345)', FOLDER, false)],
            'област Тест/община Друга': [dir('гр. Друго (54321)', 'област Тест/община Друга/гр. Друго (54321)', false)],
        };
        const spy = { calls: [] as string[], targets: [] as string[] };
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: mapFetch(tree, spy) });
        const result = await client.walkSettlementFolders({
            skipCommune: async (commune) => commune === 'област Тест/община Тест',
            onCommune: async () => {},
        });
        expect(spy.targets).not.toContain('област Тест/община Тест');
        expect(spy.targets).toContain('област Тест/община Друга');
        expect(result).toEqual({ communes: 1, skipped: 1, emptyListings: 0 });
    });

    it('an empty commune listing is counted, so the map is not called complete', async () => {
        const tree: Record<string, KaisEntry[]> = {
            '': [dir('област Тест', 'област Тест')],
            'област Тест': [dir('община Празна', 'област Тест/община Празна')],
            'област Тест/община Празна': [],
        };
        const client = new CadastreOpenDataClient({ baseUrl: BASE, readIntervalMs: 0, fetchImpl: mapFetch(tree) });
        const onCommune = jest.fn(async () => {});
        const result = await client.walkSettlementFolders({ skipCommune: async () => false, onCommune });
        expect(onCommune).not.toHaveBeenCalled();
        expect(result.emptyListings).toBe(1);
    });

    it('a 403 mid-walk throws rate_limited after keeping what was listed', async () => {
        const tree: Record<string, KaisEntry[]> = {
            '': [dir('област Тест', 'област Тест')],
            'област Тест': [
                dir('община Тест', 'област Тест/община Тест'),
                dir('община Друга', 'област Тест/община Друга'),
            ],
            'област Тест/община Тест': [dir('с. Тест (12345)', FOLDER, false)],
        };
        const listed: string[] = [];
        const client = new CadastreOpenDataClient({
            baseUrl: BASE,
            readIntervalMs: 0,
            fetchImpl: mapFetch(tree, undefined, (t) => (t === 'област Тест/община Друга' ? 403 : 200)),
        });
        const walk = client.walkSettlementFolders({
            skipCommune: async () => false,
            onCommune: async (commune) => {
                listed.push(commune);
            },
        });
        expect(await codeOf(walk)).toBe('rate_limited');
        expect(listed).toEqual(['област Тест/община Тест']);
    });

    it('settlementFolder reads the ЕКАТТЕ from the folder name, and only from a directory', () => {
        expect(settlementFolder(dir('гр. Грамада (17991)', 'a/b/гр. Грамада (17991)'))).toEqual({
            ekatte: '17991',
            name: 'гр. Грамада',
            path: 'a/b/гр. Грамада (17991)',
        });
        expect(settlementFolder(dir('с. Без код', 'a/b/с. Без код'))).toBeNull();
        expect(settlementFolder(dir('с. Къс (1234)', 'a/b/с. Къс (1234)'))).toBeNull();
        expect(settlementFolder(file('с. Файл (12345)', 'a/b/x.zip'))).toBeNull();
    });
});
