/**
 * Production embeddings run on the VM's own `tei` service (owner ruling
 * 2026-12-21). This holds the wiring that makes that true, read from the
 * compose file itself:
 *
 *   - app and worker carry the SAME seven `AI_EMBED_*` values. A worker that
 *     embedded chunks with one model while the app embedded questions with
 *     another would search vectors in the wrong space with nothing failing;
 *   - the base URL names the `tei` service, so text goes to the container on
 *     the internal network and nowhere else;
 *   - `tei` publishes no port and pins its model by revision, because
 *     `--model-id` alone follows the upstream branch and would change every
 *     vector on a recreate with no diff here.
 */
import fs from 'fs';
import path from 'path';
import yaml from 'js-yaml';

const COMPOSE = path.join(__dirname, '../../deploy/docker-compose.vm.yml');

const EMBED_KEYS = [
    'AI_EMBED_BACKEND',
    'AI_EMBED_BASE_URL',
    'AI_EMBED_API_KEY',
    'AI_EMBED_MODEL',
    'AI_EMBED_QUERY_PREFIX',
    'AI_EMBED_PASSAGE_PREFIX',
    'AI_EMBED_REVISION',
] as const;

interface Svc {
    environment?: Record<string, string>;
    ports?: unknown[];
    command?: string[];
    networks?: string[];
    depends_on?: Record<string, { condition: string }>;
}

function services(): Record<string, Svc> {
    return (yaml.load(fs.readFileSync(COMPOSE, 'utf8')) as { services: Record<string, Svc> }).services;
}

function embedEnv(svc: Svc): Record<string, string | undefined> {
    return Object.fromEntries(EMBED_KEYS.map((k) => [k, svc.environment?.[k]]));
}

describe('production embeddings: the tei service and its wiring', () => {
    const svcs = services();

    it('app and worker carry the same seven embedding values', () => {
        const app = embedEnv(svcs.app);
        expect(app).toEqual(embedEnv(svcs.worker));
        expect(app).toEqual({
            AI_EMBED_BACKEND: 'tei',
            AI_EMBED_BASE_URL: 'http://tei:80/v1',
            AI_EMBED_API_KEY: 'tei',
            AI_EMBED_MODEL: 'intfloat/multilingual-e5-base',
            AI_EMBED_QUERY_PREFIX: 'query: ',
            AI_EMBED_PASSAGE_PREFIX: 'passage: ',
            AI_EMBED_REVISION: 'd128750597153bb5987e10b1c3493a34e5a4502a',
        });
    });

    it('the base URL names a service this file defines, on the same network', () => {
        const host = new URL(svcs.app.environment!.AI_EMBED_BASE_URL).hostname;
        expect(svcs[host]).toBeDefined();
        expect(svcs[host].networks).toEqual(expect.arrayContaining(svcs.app.networks ?? []));
    });

    it('tei publishes no port and serves the model the app names, pinned by revision', () => {
        const tei = svcs.tei;
        expect(tei.ports).toBeUndefined();
        const cmd = tei.command ?? [];
        expect(cmd[cmd.indexOf('--model-id') + 1]).toBe(svcs.app.environment!.AI_EMBED_MODEL);
        expect(cmd[cmd.indexOf('--revision') + 1]).toMatch(/^[0-9a-f]{40}$/);
        // The revision is in the query-vector cache key. Left behind, a model
        // revision change would search new passages with cached old vectors.
        expect(cmd[cmd.indexOf('--revision') + 1]).toBe(svcs.app.environment!.AI_EMBED_REVISION);
    });

    it('app and worker start without waiting for tei to be healthy (keyword-only fallback)', () => {
        for (const name of ['app', 'worker']) {
            expect(svcs[name].depends_on?.tei?.condition).toBe('service_started');
        }
    });
});
