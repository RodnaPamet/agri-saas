/**
 * P11.1 (#1202) — every agrent service on the shared VM has a ceiling.
 *
 * The `agrent` host also runs playerz, a separate live product. Before P11.1
 * no agrent container carried a limit, so a leaking Node heap or a Chromium
 * that never exited could take memory from playerz, and the kernel's OOM
 * killer picks by size, not by owner.
 *
 * Three properties, all derived from `deploy/docker-compose.vm.yml`:
 *
 *   1. every service declares BOTH a memory and a cpus limit, so a new
 *      service cannot arrive unlimited;
 *   2. no `cpus` exceeds the host. Docker refuses to create such a container,
 *      and that refusal would surface in `deploy/apply.sh`, mid-apply, on
 *      production;
 *   3. the memory ceilings SUM to no more than AGRENT_MEMORY_BUDGET. That sum
 *      is the claim that playerz keeps its share even if every agrent
 *      container hits its ceiling at once, and raising one limit has to fit
 *      under it.
 *
 * The numbers behind the budget are in
 * docs/implementation-notes/2026-12-21-p11-1-vm-capacity.md.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

const COMPOSE = path.join(__dirname, '../../deploy/docker-compose.vm.yml');

/** The smaller of the two machine shapes this repo's docs have claimed. */
const HOST_CPUS = 2;
const GiB = 1024 ** 3;
/**
 * Of the host's 16 GiB: playerz, the OS and the page cache keep the rest.
 *
 * 11 GiB until 2026-12-21, when the owner raised it to 12.5 GiB to fit the
 * self-hosted embedding server (`tei`, 2 GiB). Measured that day before the
 * change: the whole host used 4.3 GiB (agrent ~1.2 GiB, playerz and the rest
 * ~0.6 GiB) with 11.6 GiB available, and these are ceilings, not reservations.
 */
const AGRENT_MEMORY_BUDGET = 12.5 * GiB;

interface Svc {
    deploy?: { resources?: { limits?: { memory?: string | number; cpus?: string | number } } };
}

function bytes(v: string | number): number {
    const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)b?$/i.exec(String(v).trim());
    if (!m) throw new Error(`unreadable memory size ${v}`);
    const unit = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase() as '' | 'k' | 'm' | 'g'];
    return Math.round(parseFloat(m[1]) * unit);
}

function limitProblems(src: string): { problems: string[]; total: number; count: number } {
    const svcs = (yaml.load(src) as { services: Record<string, Svc> }).services;
    const problems: string[] = [];
    let total = 0;
    for (const [name, svc] of Object.entries(svcs)) {
        const lim = svc.deploy?.resources?.limits;
        if (!lim?.memory) problems.push(`${name}: no memory limit`);
        else total += bytes(lim.memory);
        if (lim?.cpus === undefined) problems.push(`${name}: no cpus limit`);
        else if (!(Number(lim.cpus) > 0 && Number(lim.cpus) <= HOST_CPUS)) {
            problems.push(`${name}: cpus ${lim.cpus} outside (0, ${HOST_CPUS}]`);
        }
    }
    if (total > AGRENT_MEMORY_BUDGET) {
        problems.push(`memory ceilings sum to ${(total / GiB).toFixed(2)} GiB, over the ${AGRENT_MEMORY_BUDGET / GiB} GiB budget`);
    }
    return { problems, total, count: Object.keys(svcs).length };
}

describe('production compose: every service has a resource ceiling (P11.1)', () => {
    const src = fs.readFileSync(COMPOSE, 'utf8');
    const { problems, total, count } = limitProblems(src);

    it('reports its population', () => {
        console.log(`[vm-resource-limits] ${count} service(s), memory ceilings sum to ${(total / GiB).toFixed(2)} GiB of a ${AGRENT_MEMORY_BUDGET / GiB} GiB budget`);
        expect(count).toBeGreaterThanOrEqual(10);
    });

    it('has a memory and cpus limit on every service, within the host and the budget', () => {
        expect(problems).toEqual([]);
    });

    describe('the detector (positive controls)', () => {
        it('flags a service with no limits', () => {
            expect(limitProblems('services:\n  x:\n    image: a:1\n').problems).toEqual([
                'x: no memory limit',
                'x: no cpus limit',
            ]);
        });

        it('flags cpus above the host and a sum over the budget', () => {
            const big = `services:
  a:
    deploy: { resources: { limits: { cpus: "4", memory: 8g } } }
  b:
    deploy: { resources: { limits: { cpus: "1", memory: 5g } } }
`;
            const p = limitProblems(big).problems;
            expect(p).toContain(`a: cpus 4 outside (0, ${HOST_CPUS}]`);
            expect(p.some((x) => x.startsWith('memory ceilings sum to 13.00 GiB'))).toBe(true);
        });
    });
});
