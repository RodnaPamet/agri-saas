/**
 * Notification emails are written in the RECIPIENT's language (#694 step 2).
 *
 * The existing `notification-templates.test.ts` passes `'en'` and asserts the
 * English copy, which is the right regression net for the templates — but it
 * would pass just as happily against a builder that ignored its `locale`
 * argument entirely. This file is the half that cannot.
 *
 * ## Why the locale is a REQUIRED field on `EnqueueEmailInput`
 *
 * The outbox row stores RENDERED text (`prisma/schema/automation.prisma:80-100`
 * has `subject` / `bodyText` / `bodyHtml`, and no locale column), so the
 * language is frozen at enqueue time. A defaulted locale would be
 * indistinguishable from a chosen one and would silently ship `bg` to an
 * English speaker. Making it required cost three call sites and TypeScript
 * found all three.
 *
 * ## Sender vs recipient
 *
 * `getTranslations()` resolves from the request cookie — the SENDER's language.
 * On task assignment the sender is the assigner and the recipient is the
 * assignee, and they are routinely different people. `translateFor` takes an
 * explicit locale for exactly that reason; the assertions below pin it.
 */
import { readCatalogue } from '../helpers/catalogue';
import {
    buildTaskAssignedEmail,
} from '@/app-layer/notifications/templates';
const en = readCatalogue('en');
const bg = readCatalogue('bg');

const EN = en.notificationEmail as unknown as Record<string, Record<string, string>>;
const BG = bg.notificationEmail as unknown as Record<string, Record<string, string>>;

const taskPayload = {
    taskTitle: 'Repair the east irrigation line',
    taskKey: 'TSK-42',
    taskType: 'TASK',
    assigneeName: 'Ivan Petrov',
    assignerName: 'Bob Manager',
    tenantSlug: 'acme-farm',
};

describe('buildTaskAssignedEmail', () => {
    it('writes Bulgarian for a bg recipient', async () => {
        const res = await buildTaskAssignedEmail(taskPayload, 'bg');
        expect(res.subject).toContain('Възложена ви е задача');
        expect(res.bodyText).toContain('Здравейте, Ivan Petrov,');
        expect(res.subject).not.toContain('Task assigned');
    });

    it('writes English for an en recipient', async () => {
        const res = await buildTaskAssignedEmail(taskPayload, 'en');
        expect(res.subject).toContain('Task assigned to you');
        expect(res.subject).not.toContain('Възложена');
    });

    it('keeps the task key, title and link identical in both languages', async () => {
        // Data is data. Only the prose is translated — a bug here would show up
        // as a Bulgarian email that has lost its deep link.
        const [e, b] = await Promise.all([
            buildTaskAssignedEmail(taskPayload, 'en'),
            buildTaskAssignedEmail(taskPayload, 'bg'),
        ]);
        for (const res of [e, b]) {
            expect(res.subject).toContain('[TSK-42]');
            expect(res.subject).toContain('Repair the east irrigation line');
            expect(res.bodyHtml).toContain('/t/acme-farm/farm-tasks');
        }
    });

    it('translates the with-assigner and without-assigner branches separately', async () => {
        // Two different catalogue keys, and the fallback branch is the one a
        // single happy-path test would miss.
        const withAssigner = await buildTaskAssignedEmail(taskPayload, 'bg');
        const without = await buildTaskAssignedEmail(
            { ...taskPayload, assignerName: undefined },
            'bg',
        );
        expect(withAssigner.bodyText).toContain('Bob Manager');
        expect(without.bodyText).not.toContain('Bob Manager');
        expect(without.bodyText).toContain(BG.taskAssigned.intro.replace('{taskType}', 'task'));
    });
});

describe('the catalogues themselves', () => {
    it('are genuinely different — bg is not a copy of en', async () => {
        // The failure this guards is a translation PR that adds the keys and
        // pastes the English values. `i18n-completeness` flags prose-shaped
        // duplicates, but this asserts it at the rendered-output level.
        for (const ns of ['taskAssigned', 'evidenceExpiring'] as const) {
            expect(Object.keys(EN[ns]).sort()).toEqual(Object.keys(BG[ns]).sort());
            for (const key of Object.keys(EN[ns])) {
                expect(BG[ns][key]).not.toBe(EN[ns][key]);
            }
        }
    });

    it('keep every interpolation placeholder in both languages', async () => {
        // A dropped `{days}` renders as a sentence with a hole in it, and
        // nothing else in the stack would notice.
        const placeholders = (v: string) => (v.match(/\{[a-zA-Z]+\}/g) ?? []).sort();
        for (const ns of ['taskAssigned', 'evidenceExpiring'] as const) {
            for (const key of Object.keys(EN[ns])) {
                expect(placeholders(BG[ns][key])).toEqual(placeholders(EN[ns][key]));
            }
        }
    });
});
