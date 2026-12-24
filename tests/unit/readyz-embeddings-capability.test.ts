/**
 * `capabilities.embeddings` on `/api/readyz` (retrieval hardening, 2026-12-24).
 *
 * The embedder is a real local HTTP server here, or a port nothing listens on:
 * the states are answers to a request, so a request is made.
 */
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { readFileSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';
import spec from '@/generated/openapi.json';
import {
    embeddingsCapability,
    resetEmbeddingsCapabilityCache,
    type EmbeddingsReader,
} from '@/app-layer/ai/rag/embeddings-capability';

const KEYS = ['AI_EMBED_BACKEND', 'AI_EMBED_BASE_URL', 'FEATURE_FLAGS_FORCE_OFF', 'NODE_ENV'] as const;
const env = process.env as Record<string, string | undefined>;
const saved = Object.fromEntries(KEYS.map((k) => [k, env[k]]));

let server: Server;
let requests: string[] = [];
let answer: (path: string) => number | 'hang' = () => 200;
let base = '';

beforeAll(async () => {
    server = createServer((req, res) => {
        requests.push(req.url ?? '');
        const status = answer(req.url ?? '');
        if (status === 'hang') return;
        res.statusCode = status;
        res.end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
});

beforeEach(() => {
    resetEmbeddingsCapabilityCache();
    requests = [];
    answer = () => 200;
    delete env.FEATURE_FLAGS_FORCE_OFF;
    env.AI_EMBED_BACKEND = 'tei';
    env.AI_EMBED_BASE_URL = `${base}/v1`;
});
afterEach(() => {
    for (const k of KEYS) {
        if (saved[k] === undefined) delete env[k];
        else env[k] = saved[k];
    }
});

/** A database whose flag row and count of vector-less chunks are given. */
function db(over: { flag?: boolean | Error; missing?: number | Error } = {}): EmbeddingsReader {
    return {
        $queryRawUnsafe: async <T,>(sql: string) => {
            const value = /"FeatureFlag"/.test(sql) ? (over.flag ?? false) : (over.missing ?? 0);
            if (value instanceof Error) throw value;
            return [typeof value === 'boolean' ? { on: value } : { n: value }] as T;
        },
    };
}

describe('embeddingsCapability', () => {
    it('ok: the embedder answers its health route', async () => {
        await expect(embeddingsCapability(db())).resolves.toEqual({ state: 'ok', missingVectors: 'none' });
        expect(requests).toEqual(['/health']);
    });

    it.each([
        ['refuses the connection', () => { env.AI_EMBED_BASE_URL = 'http://127.0.0.1:1/v1'; }],
        ['answers an error', () => { answer = () => 503; }],
        ['does not answer in time', () => { answer = () => 'hang'; }],
    ])('unreachable: the embedder %s', async (_what, arrange) => {
        arrange();
        await expect(embeddingsCapability(db())).resolves.toMatchObject({ state: 'unreachable' });
    });

    it('keyword_only: the rollback flag is on, or the global kill switch is', async () => {
        await expect(embeddingsCapability(db({ flag: true }))).resolves.toMatchObject({ state: 'keyword_only' });
        resetEmbeddingsCapabilityCache();
        env.FEATURE_FLAGS_FORCE_OFF = '1';
        await expect(embeddingsCapability(db())).resolves.toMatchObject({ state: 'keyword_only' });
        expect(requests).toEqual([]);
    });

    it('an unreadable flag table leaves vectors on, as retrieval reads it', async () => {
        await expect(embeddingsCapability(db({ flag: new Error('down') }))).resolves.toMatchObject({ state: 'ok' });
    });

    it('never calls a hosted provider from this anonymous endpoint', async () => {
        env.AI_EMBED_BACKEND = 'openai';
        await expect(embeddingsCapability(db())).resolves.toMatchObject({ state: 'unknown' });
        expect(requests).toEqual([]);
    });

    it('unconfigured: production with no embedding host', async () => {
        delete env.AI_EMBED_BACKEND;
        delete env.AI_EMBED_BASE_URL;
        env.NODE_ENV = 'production';
        await expect(embeddingsCapability(db())).resolves.toMatchObject({ state: 'unconfigured' });
    });

    it.each([
        [0, 'none'], [1, 'some'], [99, 'some'], [100, 'many'], [new Error('down'), 'unknown'],
    ] as const)('%s chunk(s) without a vector read as %s', async (missing, band) => {
        await expect(embeddingsCapability(db({ missing }))).resolves.toMatchObject({ missingVectors: band });
    });

    it('unknown throughout without a database client', async () => {
        await expect(embeddingsCapability(null)).resolves.toEqual({ state: 'unknown', missingVectors: 'unknown' });
    });

    it('one reading serves thirty seconds of probes', async () => {
        await embeddingsCapability(db(), 0);
        await embeddingsCapability(db(), 29_000);
        expect(requests).toHaveLength(1);
        await embeddingsCapability(db(), 30_000);
        expect(requests).toHaveLength(2);
    });
});

/** A renamed field or state would leave a check failing, or passing, for ever. */
describe('infra/alerts/embeddings.yml names fields and states the endpoint has', () => {
    const { monitors } = yaml.load(
        readFileSync(join(__dirname, '../../infra/alerts/embeddings.yml'), 'utf8'),
    ) as {
        monitors: Array<{ name: string; expect: { json_path: string; passing_states: string[] } }>;
    };
    const documented: Record<string, { enum: string[] }> =
        spec.components.schemas.ReadinessReport.properties.capabilities.properties.embeddings.properties;

    it.each([
        ['agrent-embeddings-server', 'state', ['unreachable']],
        ['agrent-embeddings-backlog', 'missingVectors', ['many']],
    ])('%s fails on exactly the states it is for', (name, field, failing) => {
        const m = monitors.find((x) => x.name === name)!;
        expect(m.expect.json_path).toBe(`$.capabilities.embeddings.${field}`);
        const values = documented[field].enum;
        expect(values.filter((v) => !m.expect.passing_states.includes(v))).toEqual(failing);
        expect(m.expect.passing_states.filter((v) => !values.includes(v))).toEqual([]);
    });
});
