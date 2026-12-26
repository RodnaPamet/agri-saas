/**
 * The assistant offers to prepare only what the calling app can open (#3886).
 *
 * A phone stays on an old version for weeks. A kind it has no form for would
 * be answered as "prepared" over a card that opens nothing, so the kind is
 * never offered to the model, and not run if the model asks for it anyway.
 */
import { PAGE_FORMS } from '@/lib/assistant/page-forms';
import {
    KINDS_BEFORE_THE_HEADER,
    OPENABLE_PROPOSALS_HEADER,
    openableChanges,
    openableMessages,
    openablePageForms,
    openableProposals,
    opensSeveralForms,
    SEVERAL_FORMS,
} from '@/app-layer/ai/assistant/openable-proposals';
import { CHANGE_SUBJECTS } from '@/app-layer/ai/assistant/change-draft';
import { MESSAGE_TARGETS, PROPOSAL_KINDS } from '@/app-layer/ai/assistant/propose';
import { ASSISTANT_TOOLS, runTool, toolDefs } from '@/app-layer/ai/assistant/tools';
import { ASSISTANT_SCREENS } from '@/lib/assistant/screens';
import { makeRequestContext } from '../../helpers/make-context';

const PROPOSING = Object.entries(ASSISTANT_TOOLS).filter(([, t]) => t.proposes);

describe('the header an app names its forms in', () => {
    it('is the name the phone sends', () => {
        expect(OPENABLE_PROPOSALS_HEADER).toBe('X-Agrent-Proposals');
    });

    it('absent means the kinds that shipped before it, and that list is closed', () => {
        expect(openableProposals(null)).toEqual(['treatment', 'activity', 'cost']);
        expect(KINDS_BEFORE_THE_HEADER).toEqual(['treatment', 'activity', 'cost']);
    });

    it('takes the kinds in any order, spacing or case, once each', () => {
        expect(openableProposals('cost, treatment')).toEqual(['treatment', 'cost']);
        expect(openableProposals('COST,cost ,  Treatment')).toEqual(['treatment', 'cost']);
    });

    it('ignores a name this server does not know, and keeps the rest', () => {
        expect(openableProposals('lease, cost, __proto__')).toEqual(['cost']);
    });

    it('naming nothing known means the app opens nothing', () => {
        expect(openableProposals('')).toEqual([]);
        expect(openableProposals('lease')).toEqual([]);
    });

    it('«several» says the app shows every form, and is never a kind', () => {
        expect(opensSeveralForms('cost, Several')).toBe(true);
        expect(openableProposals('cost, several')).toEqual(['cost']);
        for (const header of [null, '', 'cost', 'severally']) expect(opensSeveralForms(header)).toBe(false);
        expect(PROPOSAL_KINDS).not.toContain('several');
    });

    it('a correction is named record by record, and the bare word names none', () => {
        expect(openableChanges('cost, change.expense, Change.Task, change.lease, change.listing')).toEqual(['task', 'expense', 'listing']);
        for (const header of [null, '', 'change', 'task, expense']) expect(openableChanges(header)).toEqual([]);
    });

    it('a message is named composer by composer, and the bare word names none', () => {
        expect(openableMessages('cost, message.channel, Message.Listing, message.sms')).toEqual(['listing', 'channel']);
        for (const header of [null, '', 'message', 'listing, channel']) expect(openableMessages(header)).toEqual([]);
    });

    it('a web form is named form by form, and the bare word names none', () => {
        expect(openablePageForms('cost, page_form.season, Page_Form.Machine, page_form.greenhouse')).toEqual(['machine', 'season']);
        for (const header of [null, '', 'page_form', 'machine, season']) expect(openablePageForms(header)).toEqual([]);
    });

    it('an app that opens everything still fits in the header', () => {
        const all = [
            ...PROPOSAL_KINDS,
            ...CHANGE_SUBJECTS.map((s) => `change.${s}`),
            ...MESSAGE_TARGETS.map((t) => `message.${t}`),
            ...PAGE_FORMS.map((f) => `page_form.${f}`),
            SEVERAL_FORMS,
        ].join(', ');
        expect(openablePageForms(all)).toEqual([...PAGE_FORMS]);
        expect(opensSeveralForms(all)).toBe(true);
    });

    it('reads no further than 2000 characters', () => {
        expect(openableProposals(`${'x'.repeat(1990)}, cost`)).toEqual(['cost']);
        expect(openableProposals(`${'x'.repeat(2000)}, cost`)).toEqual([]);
    });
});

describe('a proposal the app cannot open', () => {
    it('control: every kind has a tool that prepares it', () => {
        expect([...new Set(PROPOSING.map(([, t]) => t.proposes))].sort()).toEqual([...PROPOSAL_KINDS].sort());
    });

    it.each(PROPOSING)('%s is offered exactly when its kind is named', (name, tool) => {
        const offered = (proposals: readonly (typeof PROPOSAL_KINDS)[number][]) =>
            // A correction is named by its records; the bare kind names none.
            toolDefs({ farmData: true, proposals, changes: proposals.includes('change') ? CHANGE_SUBJECTS : [], messages: proposals.includes('message') ? MESSAGE_TARGETS : [], pageForms: proposals.includes('page_form') ? PAGE_FORMS : [] })
                .some((d) => d.name === name);
        expect(offered([tool.proposes!])).toBe(true);
        expect(offered(PROPOSAL_KINDS.filter((k) => k !== tool.proposes))).toBe(false);
    });

    it('a caller that does not say gets the closed list, never every kind', () => {
        const kinds = new Set(
            toolDefs({ farmData: true }).flatMap((d) => ASSISTANT_TOOLS[d.name]!.proposes ?? []),
        );
        expect([...kinds].sort()).toEqual([...KINDS_BEFORE_THE_HEADER].sort());
    });

    it.each(PROPOSING)('%s is not run when the model asks for it anyway', async (name) => {
        const outcome = await runTool(
            makeRequestContext('EDITOR', { tenantId: 't1', userId: 'u1' }),
            name,
            '{}',
            { farmData: true, proposals: [] },
        );
        expect(outcome).toMatchObject({ ok: false, content: `No such tool: ${name}` });
    });

    it('leaves every tool that prepares nothing alone', () => {
        const readers = Object.keys(ASSISTANT_TOOLS).filter((n) => !ASSISTANT_TOOLS[n]!.proposes).sort();
        expect(toolDefs({ farmData: true, proposals: [], files: true, screens: ASSISTANT_SCREENS }).map((d) => d.name).sort()).toEqual(readers);
    });
});
