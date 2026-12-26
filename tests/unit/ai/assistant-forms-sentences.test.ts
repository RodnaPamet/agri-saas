/**
 * The list behind the paid test `assistant-forms.sentences.ts`, held to the
 * action list and to the real tools. Costs nothing: no model is asked.
 */
import { CHANGE_SUBJECTS } from '@/app-layer/ai/assistant/change-draft';
import { formsOf } from '@/app-layer/ai/assistant/farm-drafts';
import { MESSAGE_TARGETS } from '@/app-layer/ai/assistant/propose';
import { ASSISTANT_TOOLS } from '@/app-layer/ai/assistant/tools';
import { ASSISTANT_ACTIONS } from '@/lib/assistant/actions';
import { PAGE_FORM, PAGE_FORMS, type PageFormName } from '@/lib/assistant/page-forms';

import { FORM_SENTENCES, wrongChoice, type FormSentence } from '../../evals/assistant-forms.sentences';

const of = (action: string) => FORM_SENTENCES.find((s) => s.action === action)!;

it('every form of the action list has one sentence', () => {
    const forms = ASSISTANT_ACTIONS.filter((a) => a.way === 'FORM').map((a) => a.key);
    const had = FORM_SENTENCES.map((s) => s.action);
    expect(forms.filter((key) => !had.includes(key))).toEqual([]);
    expect(had.filter((key, i) => had.indexOf(key) !== i)).toEqual([]);
    const known = new Set(ASSISTANT_ACTIONS.map((a) => a.key));
    expect(had.filter((key) => !known.has(key))).toEqual([]);
});

it.each(FORM_SENTENCES.map((s) => [s.action, s] as const))('%s names a tool and a form that exist', (_a, s) => {
    for (const way of [s, ...(s.orElse ?? [])]) {
        expect(Object.keys(ASSISTANT_TOOLS)).toContain(way.tool);
        const pages: readonly string[] = way.tool.endsWith('_form') ? formsOf(way.tool as never, PAGE_FORMS) : [];
        if (pages.length > 0) expect(pages).toContain(way.form);
    }
    if (s.tool === 'propose_change') expect(CHANGE_SUBJECTS).toContain(s.subject);
    if (s.tool === 'propose_message') expect(MESSAGE_TARGETS).toContain(s.target);
    // The form says itself which action it is, new or changed.
    if (s.form !== undefined) {
        const form = PAGE_FORM[s.form as PageFormName] as { add: string; edit?: string };
        expect(s.corrects ? form.edit : form.add).toBe(s.action);
    }
});

it('says what was chosen instead', () => {
    const call = (name: string, args: Record<string, unknown> = {}) => ({ name, args });
    const edit: FormSentence = of('grain.contract-edit');
    expect(wrongChoice(edit, [call('list_blocks'), call('propose_grain_form', { form: 'contract', correct: 'мелница' })])).toBeNull();
    // A second contract instead of a change to the first.
    expect(wrongChoice(edit, [call('propose_grain_form', { form: 'contract' })])).toBe('chose propose_grain_form:contract');
    expect(wrongChoice(edit, [])).toBe('no form was prepared');
    expect(wrongChoice(of('tasks.finish'), [call('propose_task_close'), call('propose_task')])).toBe('also chose propose_task');
    // A detour that prepared nothing, and then the right form.
    expect(wrongChoice(edit, [
        { ...call('propose_change', { subject: 'listing' }), result: { prepared: false } },
        call('propose_grain_form', { form: 'contract', correct: 'мелница' }),
    ])).toBeNull();
    expect(wrongChoice(of('diary.entry-edit'), [call('list_journal_entries')])).toBeNull();
    expect(wrongChoice(of('diary.entry-add'), [call('propose_grain_form', { form: 'yield' })])).toBeNull();
});
