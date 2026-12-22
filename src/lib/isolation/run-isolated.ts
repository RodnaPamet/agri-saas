/**
 * Run a parser over an uploaded file in a child process that can be killed.
 *
 * ## Why a process
 *
 * pdf-lib and xmldom are synchronous. While they work nothing else in the
 * process runs, so a deadline set beside them cannot fire, and a file that
 * expands far beyond its size stalls or exhausts the process that serves every
 * farm. The bound has to come from outside the parser.
 *
 * A `worker_threads` Worker is the lighter tool and was measured first. Its
 * `resourceLimits` do not hold: with a 256 MB limit, one allocation pattern
 * grew to 8 GB and then aborted the WHOLE process, not the thread. In a child,
 * `--max-old-space-size` is V8's own hard limit, an abort ends only the child,
 * and SIGKILL stops a spinning loop.
 *
 * ## Why the program is a string
 *
 * The production image ships no source tree and the two bundlers (webpack for
 * the web, esbuild for the worker) would each need an extra entry point for a
 * file. A string passed to `node -e` needs neither. It loads its libraries
 * from the image's `node_modules`, which ships whole, so a package used only
 * here must stay in `dependencies`: `isolated-parsers-ship.test.ts` holds that.
 *
 * The child gets an EMPTY environment, so a parser fed somebody else's bytes
 * has no secret to read.
 */
import { spawn } from 'node:child_process';

import { withHeavyDecodeSlot } from './decode-slots';

/** Exit codes the child programs use. Node's own are 1-13 and 128+signal. */
export const EXIT_OVER_LIMIT = 40;
export const EXIT_UNREADABLE = 41;

/**
 * Shared opening of every child program: `load` resolves from the app's
 * `node_modules`, and the console is silenced because the parsers write a line
 * per malformed object.
 *
 * It first volunteers to be the process the kernel kills when the container
 * runs out of memory. Typed arrays sit outside V8's heap limit, so the child
 * can still fill the container, and the kernel may then choose the larger
 * process beside it: the one serving every farm. Raising the score needs no
 * privilege, and where it is refused (no /proc, not Linux) nothing is lost.
 */
const PRELUDE = `
'use strict';
try { process.getBuiltinModule('node:fs').writeFileSync('/proc/self/oom_score_adj', '1000'); } catch {}
const load = process.getBuiltinModule('node:module').createRequire(process.argv[1] + '/package.json');
const limits = JSON.parse(process.argv[2]);
for (const k of ['log', 'info', 'warn', 'error', 'debug']) console[k] = () => {};
const readInput = async () => {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return Buffer.concat(chunks);
};
const overLimit = () => process.exit(${EXIT_OVER_LIMIT});
const unreadable = (err) => {
    process.stderr.write(String((err && err.message) || err).slice(0, 500), () => process.exit(${EXIT_UNREADABLE}));
};
const respond = (out) => process.stdout.write(out, () => process.exit(0));
`;

export type IsolatedOutcome =
    | { kind: 'ok'; output: Buffer }
    /** The file is not what its format says; `detail` is the parser's message. */
    | { kind: 'unreadable'; detail: string }
    /** It read as valid so far and needs more than it may have. */
    | { kind: 'over-limit'; bound: 'work' | 'memory' | 'time' };

/** The program could not be run at all. A server fault, never a bad file. */
export class IsolatedRunError extends Error {
    constructor(message: string, cause?: unknown) {
        super(message);
        this.name = 'IsolatedRunError';
        if (cause !== undefined) this.cause = cause;
    }
}

export interface IsolatedParser {
    /** JavaScript run after `PRELUDE`, inside an async function. */
    program: string;
    /** JSON-safe numbers the program reads as `limits`. */
    limits: Readonly<Record<string, number>>;
    /** V8 heap ceiling. Typed arrays are outside it: bound those in `program`. */
    heapMb: number;
    timeoutMs: number;
    maxOutputBytes: number;
}

/**
 * Parse `input` in a child process. Resolves for every verdict about the FILE
 * and rejects only for a fault of ours (no such module, spawn failure), so a
 * server problem can never be reported as a bad file.
 */
export function runIsolated(input: Buffer, parser: IsolatedParser): Promise<IsolatedOutcome> {
    return withHeavyDecodeSlot(() => spawnParser(input, parser));
}

function spawnParser(input: Buffer, parser: IsolatedParser): Promise<IsolatedOutcome> {
    return new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            [
                `--max-old-space-size=${parser.heapMb}`,
                '-e',
                `${PRELUDE}\n(async () => {${parser.program}\n})();`,
                process.cwd(),
                JSON.stringify(parser.limits),
            ],
            // `/` is not writable by the image's user, so an aborted child
            // leaves no core file on the disk Postgres shares.
            // Next types NODE_ENV as required; the child is given nothing.
            { cwd: '/', env: {} as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe'] },
        );

        let stopped: 'work' | 'time' | null = null;
        const stop = (bound: 'work' | 'time') => {
            stopped ??= bound;
            child.kill('SIGKILL');
        };
        const deadline = setTimeout(() => stop('time'), parser.timeoutMs);

        const out: Buffer[] = [];
        let outBytes = 0;
        child.stdout.on('data', (chunk: Buffer) => {
            outBytes += chunk.length;
            if (outBytes > parser.maxOutputBytes) stop('work');
            else out.push(chunk);
        });
        let detail = '';
        child.stderr.on('data', (chunk: Buffer) => {
            if (detail.length < 2000) detail += chunk.toString('utf8');
        });
        // The child may exit before it has read everything; that is EPIPE here
        // and the exit code below is the answer.
        child.stdin.on('error', () => undefined);
        child.stdin.end(input);

        child.on('error', (err) => {
            clearTimeout(deadline);
            reject(new IsolatedRunError('isolated parser could not be started', err));
        });
        child.on('close', (code, signal) => {
            clearTimeout(deadline);
            if (stopped) return resolve({ kind: 'over-limit', bound: stopped });
            if (code === 0) return resolve({ kind: 'ok', output: Buffer.concat(out, outBytes) });
            if (code === EXIT_OVER_LIMIT) return resolve({ kind: 'over-limit', bound: 'work' });
            if (code === EXIT_UNREADABLE) return resolve({ kind: 'unreadable', detail });
            // V8 aborts on its heap limit (SIGABRT; SIGTRAP/SIGILL on some
            // builds) and the kernel answers a full container with SIGKILL.
            if (signal !== null || (code !== null && code >= 128)) {
                return resolve({ kind: 'over-limit', bound: 'memory' });
            }
            reject(new IsolatedRunError(`isolated parser failed to run (exit ${code}): ${detail.slice(0, 500)}`));
        });
    });
}
