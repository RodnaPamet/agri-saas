/**
 * P11.1 (#1202) — the boundary between the DURABLE Redis and the CACHE Redis.
 *
 * Production runs two Redis containers since P11.1:
 *
 *   `redis`        noeviction, AOF on. BullMQ job state, rate-limit counters,
 *                  heartbeats, SSE slots, pub/sub, and small security caches.
 *                  At `maxmemory` it REFUSES WRITES, which fails every enqueue
 *                  on the box at once.
 *   `redis-cache`  allkeys-lru, no persistence. Regenerable TTL read-through
 *                  caches only. Under pressure it FORGETS.
 *
 * The split is only worth anything while two properties hold, and either can
 * drift without a single test failing:
 *
 *   1. Nothing that must survive goes to the evicting instance. An eviction
 *      there is silent. A rate-limit counter that loses its key has reset
 *      itself, and nobody sees it happen.
 *   2. The bulk caches stay OFF the durable instance. The ortho tile cache
 *      alone is bounded at ~2 GB by its own counter, against a 512 MB
 *      `maxmemory`.
 *
 * So the population is DERIVED: every file under `src/` that names
 * `getCacheRedis` must be on the CACHE_USERS list below, with its reason, and
 * every list entry must still name it. A new caller costs a visible line here.
 *
 * `list-cache.ts` is the instructive exclusion. It looks like the most obvious
 * cache in the repo and it is NOT eviction-safe. It embeds a per-(tenant,
 * entity) VERSION COUNTER in every key, and a write INCRs that counter. If LRU
 * evicts the counter while an older-version entry survives, the next read
 * computes version 0 again and serves a payload from before the write. A plain
 * TTL cache has no such state, which is why the others moved and this one
 * stayed.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
const COMPOSE_PATH = path.join(ROOT, 'deploy/docker-compose.vm.yml');

/** Files allowed to use the evicting cache, each a plain TTL read-through. */
const CACHE_USERS: Record<string, string> = {
    'src/lib/redis.ts': 'defines getCacheRedis',
    'src/lib/cache/ai-cache.ts': 'LLM response + embedding cache; a miss re-asks the model',
    'src/lib/geocoding/nominatim.ts':
        'search/street RESULTS only. The one-a-second `nominatim:slot` lock stays on getRedis(): it is a politeness bound on a third party, not a cache',
    'src/app-layer/usecases/ortho-imagery.ts':
        'ortho tiles, coverage and absences; the largest cache in the product. Its tile COUNTER moves with it, because an evicted counter only under-counts a cache that LRU now bounds anyway',
    'src/app-layer/usecases/index-tiles.ts': 'index composite lookup, TTL only',
    'src/app-layer/usecases/parcel-risk.ts': 'parcel-risk and its history, TTL only',
    'src/app-layer/usecases/trends.ts':
        'price + news payloads. invalidatePriceTrendsCache lives in the SAME file, so read and delete always hit the same instance',
    'src/app-layer/usecases/satellite-briefing.ts': 'daily field briefing, TTL only',
    'src/app/api/t/[tenantSlug]/soil/wms/[z]/[x]/[y]/route.ts': 'soil WMS tiles, base64, TTL only',
    'src/app/api/t/[tenantSlug]/cadastre/wms/[z]/[x]/[y]/route.ts': 'cadastre WMS tiles, base64, TTL only',
};

/**
 * Files that must NEVER reach the evicting instance, with the state each one
 * holds. A sample of the population, not all of it, kept because each is a
 * plausible "it is only a cache" mistake.
 */
const DURABLE_ONLY: Record<string, string> = {
    'src/app-layer/jobs/queue.ts': 'BullMQ job state',
    'src/lib/rate-limit/redisBucket.ts': 'rate-limit counters: an evicted key is a reset budget',
    'src/lib/cache/list-cache.ts': 'version counters: an evicted counter serves pre-write data',
    'src/lib/auth/suspension.ts': 'suspension verdicts, invalidated on suspend',
    'src/lib/auth/deletion-pending.ts': 'deletion freeze verdicts, invalidated on request',
    'src/lib/feature-flags.ts': 'the kill-switch table cache, invalidated on flip',
    'src/lib/realtime/stream-slots.ts': 'SSE connection slots: an evicted slot lifts the cap',
    'src/lib/cadastre/lookup-state.ts': 'bounds on walks of a public portal',
    'src/lib/observability/usage-counter.ts': 'usage counters',
    'src/lib/observability/route-outcomes.ts': 'route outcome counters',
};

function walk(dir: string, out: string[] = []): string[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
            if (e.name === 'node_modules' || e.name === '__tests__') continue;
            walk(p, out);
        } else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
    }
    return out;
}

/** Files whose CODE (comments and strings blanked) names getCacheRedis. */
function cacheCallers(files: Record<string, string>): string[] {
    return Object.entries(files)
        .filter(([, src]) => /\bgetCacheRedis\b/.test(blankNonCode(src)))
        .map(([rel]) => rel)
        .sort();
}

interface ComposeService {
    command?: string | string[];
    environment?: Record<string, string>;
    deploy?: { resources?: { limits?: { memory?: string; cpus?: string } } };
    image?: string;
}

function services(src: string): Record<string, ComposeService> {
    const doc = yaml.load(src) as { services: Record<string, ComposeService> };
    return doc.services;
}

const cmd = (s: ComposeService | undefined) =>
    Array.isArray(s?.command) ? s!.command.join(' ') : String(s?.command ?? '');

/** `384m` → bytes; `256mb` (redis-server's spelling) too. */
function bytes(v: string): number {
    const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(String(v).trim());
    if (!m) throw new Error(`unreadable size ${v}`);
    const unit = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase() as '' | 'k' | 'm' | 'g'];
    return Math.round(parseFloat(m[1]) * unit);
}

/** Problems with the two Redis services in a compose document. */
function redisProblems(src: string): string[] {
    const svc = services(src);
    const problems: string[] = [];
    const durable = cmd(svc.redis);
    const cache = cmd(svc['redis-cache']);
    if (!svc.redis) problems.push('no `redis` service');
    if (!svc['redis-cache']) problems.push('no `redis-cache` service');
    if (!/--maxmemory-policy\s+noeviction\b/.test(durable)) problems.push('redis is not noeviction');
    if (!/--appendonly\s+yes\b/.test(durable)) problems.push('redis lost its AOF');
    if (!/--maxmemory-policy\s+allkeys-lru\b/.test(cache)) problems.push('redis-cache is not allkeys-lru');
    if (!/--appendonly\s+no\b/.test(cache)) problems.push('redis-cache persists (appendonly)');
    if (!/--save\s+""/.test(cache)) problems.push('redis-cache persists (RDB save)');
    if (!/--requirepass\b/.test(cache)) problems.push('redis-cache has no password');
    for (const [name, c] of [['redis', durable], ['redis-cache', cache]] as const) {
        const max = /--maxmemory\s+(\S+)/.exec(c)?.[1];
        const limit = svc[name]?.deploy?.resources?.limits?.memory;
        if (!max) problems.push(`${name} has no --maxmemory`);
        else if (!limit) problems.push(`${name} has no container memory limit`);
        // The container ceiling must clear maxmemory with room for the process
        // and a fork. Equal or below, the kernel kills Redis before Redis
        // enforces its own policy, and the policy is never what governs.
        else if (bytes(limit) < bytes(max) * 1.25) {
            problems.push(`${name} memory limit ${limit} is too close to --maxmemory ${max}`);
        }
    }
    for (const app of ['app', 'worker']) {
        const env = svc[app]?.environment ?? {};
        if (!/@redis:6379\b/.test(env.REDIS_URL ?? '')) problems.push(`${app} REDIS_URL is not the durable redis`);
        if (!/@redis-cache:6379\b/.test(env.REDIS_CACHE_URL ?? '')) {
            problems.push(`${app} REDIS_CACHE_URL is not redis-cache`);
        }
    }
    return problems;
}

describe('cache Redis boundary (P11.1)', () => {
    const files: Record<string, string> = {};
    for (const abs of walk(path.join(ROOT, 'src'))) {
        files[path.relative(ROOT, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf8');
    }
    const callers = cacheCallers(files);

    it('reports its population', () => {
        console.log(`[cache-redis-boundary] ${callers.length} file(s) use the cache Redis, ${Object.keys(files).length} scanned`);
        // A floor, so a scan that stopped matching fails instead of passing
        // over nothing.
        expect(callers.length).toBeGreaterThanOrEqual(8);
    });

    it('every file using getCacheRedis is on the allowlist, and every entry still uses it', () => {
        expect(callers).toEqual(Object.keys(CACHE_USERS).sort());
    });

    it.each(Object.entries(DURABLE_ONLY))('%s never reaches the cache Redis (%s)', (rel) => {
        expect(files[rel]).toBeDefined();
        expect(blankNonCode(files[rel])).not.toMatch(/\bgetCacheRedis\b/);
    });

    it('the nominatim politeness slot stays on the durable client', () => {
        const src = blankNonCode(files['src/lib/geocoding/nominatim.ts'], { strings: false });
        const slot = /async function takeSlot[\s\S]*?\n}/.exec(src)?.[0] ?? '';
        expect(slot).toContain("'nominatim:slot'");
        expect(slot).toMatch(/getRedis\(\)/);
        expect(slot).not.toMatch(/getCacheRedis/);
    });

    it('the production compose runs the two instances as described', () => {
        expect(redisProblems(fs.readFileSync(COMPOSE_PATH, 'utf8'))).toEqual([]);
    });

    describe('the detectors (positive controls)', () => {
        it('a comment naming getCacheRedis is not a caller', () => {
            expect(cacheCallers({ a: '// use getCacheRedis() here', b: 'getCacheRedis();' })).toEqual(['b']);
        });

        it('flags a cache that persists or a durable Redis that evicts', () => {
            const src = fs
                .readFileSync(COMPOSE_PATH, 'utf8')
                .replace('--maxmemory-policy noeviction', '--maxmemory-policy allkeys-lru')
                .replace('--save "" --appendonly no', '--save "" --appendonly yes');
            const p = redisProblems(src);
            expect(p).toContain('redis is not noeviction');
            expect(p).toContain('redis-cache persists (appendonly)');
        });

        it('flags an app pointed at the wrong instance', () => {
            const src = fs
                .readFileSync(COMPOSE_PATH, 'utf8')
                .replace(/REDIS_CACHE_URL: redis:\/\/:\$\{REDIS_PASSWORD\}@redis-cache:6379/, 'REDIS_CACHE_URL: redis://:${REDIS_PASSWORD}@redis:6379');
            expect(redisProblems(src)).toContain('app REDIS_CACHE_URL is not redis-cache');
        });

        it('reads sizes in both compose and redis-server spellings', () => {
            expect(bytes('384m')).toBe(384 * 1024 ** 2);
            expect(bytes('256mb')).toBe(256 * 1024 ** 2);
            expect(bytes('3g')).toBe(3 * 1024 ** 3);
        });
    });
});
