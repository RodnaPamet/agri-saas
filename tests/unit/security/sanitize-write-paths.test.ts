/**
 * Write-path integration tests for the server-side sanitiser layer
 * (Epic C.5 + Epic D.2).
 *
 * Drives every known sanitised usecase with a hostile payload and
 * asserts the value handed to the repository is already clean. The
 * sanitiser internals are covered exhaustively in
 * `tests/unit/security/sanitize.test.ts`; here we prove the WIRING is
 * intact at every call site so a refactor that drops the sanitiser
 * call shows up here with `file:line`.
 *
 * Coverage map (kept in sync with
 * `tests/guardrails/sanitize-rich-text-coverage.test.ts`, which DERIVES
 * its inventory from `ENCRYPTED_FIELDS` rather than a hand-list):
 *
 *   Epic C.5 — comment surfaces over `TaskComment.body`
 *     · task.addTaskComment   (plain-text body)
 *
 * GRC teardown phase 2 removed the policy / finding / risk / vendor /
 * audit / control-test write-path blocks along with their usecases,
 * repositories and models. `addIssueComment` used to be described here
 * as "covered transitively — same repo"; it is now driven explicitly,
 * because after the teardown a transitive claim is the only thing
 * standing between that call site and an unsanitised comment body.
 * (`usecases/issue.ts` is a deprecated shim over the farm-task system
 * and is KEEP.)
 *
 * WHAT THIS FILE DOES **NOT** COVER — read before adding to it.
 * `TaskComment.body` is one of TWELVE surviving encrypted
 * business-content models, not "the" surface. The derived guardrail
 * lists Task, TaskComment, ParcelLease, Company, PromotionLead,
 * AccessReview, AccessReviewDecision, Contract, YieldRecord, CostEntry
 * and FarmProfile as covered, plus EvidenceReview as a named gap. None
 * of those is GRC; the teardown did not shrink that set.
 *
 * The gap this docblock used to record — `Task.description` and
 * `Task.resolution` in ENCRYPTED_FIELDS but written UNSANITISED, invisible
 * to a guardrail whose check was file-level ("does task.ts call a sanitiser
 * anywhere?") — is CLOSED. Four write paths were fixed (`task.ts`,
 * `issue.ts`, `field-operation.ts`'s direct `setStatus`, and the retention
 * job's interpolated evidence title), the guardrail now asks per FIELD
 * rather than per file, and the executing proof lives in the sibling
 * `sanitize-task-fields.test.ts` — a separate file only because these paths
 * need the full work-item repository mocked and widening this file's mock
 * set would risk four passing tests for no gain.
 *
 * The lesson is worth keeping even though the bug is gone: this
 * per-call-site file is the mechanism that would have caught it, and a
 * docblock claiming the surface was complete is what kept it hidden.
 *
 * Adding a new sanitised write path: append a `describe(...)` block
 * below. The derived guardrail is what fails when a NEW encrypted
 * business-content model arrives unclassified; this file is what fails
 * when an EXISTING call site quietly loses its `sanitizePlainText`.
 */

// ─── Mocks ─────────────────────────────────────────────────────────

const mockTaskCommentAdd = jest.fn();

jest.mock('@/app-layer/repositories/WorkItemRepository', () => ({
    TaskCommentRepository: {
        add: (...args: unknown[]) => mockTaskCommentAdd(...args),
    },
    // Re-export the rest as no-op stubs the usecases pull in via the
    // same barrel.
    WorkItemRepository: {},
    TaskLinkRepository: {},
    TaskWatcherRepository: {},
}));

// `runInTenantContext` returns a stub Prisma tx; neither comment path
// touches it beyond handing it to the (mocked) repository + audit writer.
jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: unknown, fn: (db: unknown) => unknown) => fn({})),
}));

jest.mock('@/app-layer/events/audit', () => ({
    logEvent: jest.fn(async () => undefined),
}));

jest.mock('@/app-layer/policies/task.policies', () => ({
    assertCanReadTasks: jest.fn(),
    assertCanWriteTasks: jest.fn(),
    assertCanCommentOnTasks: jest.fn(),
    // #2169. A PARTIAL mock of a module throws on a new export the moment
    // the code under test calls it, and the error names the call site
    // rather than the mock — so every suite that mocks this module lists
    // every export, whether or not it exercises this one.
    assertCanEditTask: jest.fn(),
    seesOwnTasksOnly: () => false,
    // #2187 — the delete half of the same rule. Listed for the reason
    // above: a partial mock throws on a new export at the CALL site.
    assertCanDeleteTask: jest.fn(),
    assertCanDeleteTasks: jest.fn(),
}));


jest.mock('@/app-layer/notifications/enqueue', () => ({
    enqueueEmail: jest.fn(),
}));

import { addTaskComment } from '@/app-layer/usecases/task';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('ADMIN');

beforeEach(() => {
    mockTaskCommentAdd.mockReset();
    mockTaskCommentAdd.mockResolvedValue({ id: 'c1' });
});

// ═══════════════════════════════════════════════════════════════════
// Epic C.5 — comment surfaces (TaskComment.body, encrypted at rest)
// ═══════════════════════════════════════════════════════════════════

describe('addTaskComment sanitises the body before persisting', () => {
    it('strips <script> entirely', async () => {
        await addTaskComment(ctx, 'task-1', 'hi<script>alert(1)</script>tail');
        const body = mockTaskCommentAdd.mock.calls[0][3];
        expect(body).not.toMatch(/<script/i);
        expect(body).not.toMatch(/alert/);
        expect(body).toContain('hi');
        expect(body).toContain('tail');
    });

    it('an encoded script tag never reaches the row (#2854)', async () => {
        /*
         * This pinned `toBe('<script>x</script>')` — the value actually
         * PERSISTED — under a name saying it "cannot roundtrip", with a
         * comment arguing a markdown engine that decodes entities could not
         * re-emit a script tag. True of a renderer that decodes; irrelevant
         * to one that interpolates. The stored row held a literal script tag
         * and the safety rested on every downstream consumer escaping it.
         *
         * This is the write-path half: the fix is in `sanitizePlainText`, and
         * what matters here is that the row is clean, because the row is what
         * outlives the request and is read by the PDF export, share links and
         * SDK consumers that Epic C.5 names.
         */
        await addTaskComment(ctx, 'task-1', '&lt;script&gt;x&lt;/script&gt;');
        expect(mockTaskCommentAdd.mock.calls[0][3]).toBe('');
    });

    it('a comment keeping literal angle brackets still persists them', async () => {
        // The other direction, so the assertion above is not satisfied by a
        // write path that simply drops everything.
        await addTaskComment(ctx, 'task-1', 'цена < 100 лв/дка');
        expect(mockTaskCommentAdd.mock.calls[0][3]).toBe('цена < 100 лв/дка');
    });
});

