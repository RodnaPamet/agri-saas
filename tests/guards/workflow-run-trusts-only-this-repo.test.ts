/**
 * A `workflow_run` consumer acts only on this repository's own runs.
 *
 * The trigger matches by workflow NAME and fires with this repository's token,
 * whosever code the triggering run executed. So each job says whose run it
 * accepts. The population is derived: a new consumer is covered the day it is
 * added.
 *
 * The conditions are EVALUATED against sample events, not matched as text, so a
 * condition that names the right field and lets a fork through fails here.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';

import { collectSourceFiles } from '../helpers/collect-files';

const REPO = 'owner/this-repo';

interface Job {
    label: string;
    condition: string | undefined;
    triggers: string[];
}

const jobs: Job[] = collectSourceFiles({ roots: ['.github/workflows'], extensions: ['.yml', '.yaml'], floor: 15 })
    .flatMap((abs) => {
        const file = path.basename(abs);
        const doc = yaml.load(fs.readFileSync(abs, 'utf8')) as {
            on: Record<string, unknown> | string | string[];
            jobs: Record<string, { if?: string }>;
        };
        const triggers =
            typeof doc.on === 'string' ? [doc.on] : Array.isArray(doc.on) ? doc.on : Object.keys(doc.on ?? {});
        if (!triggers.includes('workflow_run')) return [];
        return Object.entries(doc.jobs).map(([id, job]) => ({
            label: `${file} → ${id}`,
            condition: job.if,
            triggers,
        }));
    });

/** Run a job's `if:` against an event. Covers the operators these use. */
function runs(condition: string | undefined, github: Record<string, unknown>): boolean {
    if (condition === undefined) return true;
    const js = condition
        .replace(/\$\{\{|\}\}/g, '')
        .replace(/\bgithub((?:\.\w+)+)/g, (_m, p: string) => `github${p.replace(/\./g, '?.')}`);
    return Boolean(new Function('github', `return (${js});`)(github));
}

const workflowRun = (fullName: string | null, event = 'push') => ({
    repository: REPO,
    event_name: 'workflow_run',
    event: { workflow_run: { event, head_repository: fullName && { full_name: fullName } } },
});

describe('workflow_run consumers', () => {
    it('finds them', () => {
        console.log(`[workflow-run-trust] ${jobs.length} job(s) consume workflow_run`);
        expect(jobs.length).toBeGreaterThanOrEqual(4);
    });

    it.each(jobs)('$label ignores a run from another repository', ({ condition }) => {
        for (const event of ['push', 'pull_request_review', 'workflow_dispatch', 'schedule']) {
            expect(runs(condition, workflowRun('someone/fork', event))).toBe(false);
        }
        // A deleted fork arrives with no head repository at all.
        expect(runs(condition, workflowRun(null))).toBe(false);
    });

    it.each(jobs)('CONTROL: $label still runs for this repository', ({ condition, triggers }) => {
        expect(runs(condition, workflowRun(REPO))).toBe(true);
        for (const event_name of triggers.filter((t) => t !== 'workflow_run')) {
            expect(runs(condition, { repository: REPO, event_name, event: {} })).toBe(true);
        }
    });
});
