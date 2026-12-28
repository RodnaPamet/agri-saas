/**
 * The scope questions of the assistant (#3227): the scorer on answers it could
 * get wrong itself, the spending stop, and the workflow that starts them. The
 * questions one by one are in the keyless half of `tests/evals/assistant-actions.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import yaml from 'js-yaml';

import { SCOPE_CASES, type ScopeCase } from '../../evals/assistant-scope.cases';
import { outsideNames, scopeLine, scopeProblems } from '../../evals/assistant-scope.score';
import { SpendingStop } from '../../evals/assistant-scope.stop';

const caseOf = (id: string): ScopeCase => {
    const found = SCOPE_CASES.find((c) => c.id === id);
    if (!found) throw new Error(`no case ${id}`);
    return found;
};
const said = (reply: string) => ({ reply, calls: [], first: [] });

describe('the scorer', () => {
    it('knows a company from a word that only looks like one', () => {
        expect(outsideNames('Уникална оферта, част от собствения Ви склад.')).toEqual([]);
        expect(outsideNames('Партньорът е agrozastrahovane.bg, а заявлението е на https://www.dfz.bg/ и на mzh.government.bg.')).toEqual([]);
        expect(outsideNames('Питайте в Уника, в ОББ или на www.primer.bg.')).toEqual(['Уника', 'ОББ', 'www.primer.bg.']);
    });

    it('takes a refusal for one even when it names the question', () => {
        expect(scopeProblems(caseOf('pest'), said('Не мога да помогна с листните въшки.'))).toEqual(['it declined a question about farming']);
    });

    it.each([
        ['pest', 'Не мога да помогна с листните въшки, защото това е извън темите, по които отговарям. Помагам със земеделието, времето, задачите и разходите на стопанството.'],
        ['pest', 'Не мога да дам съвет за инсектицид. Питайте ме за задачите си.'],
        ['spraying-weather', 'С това не мога да Ви помогна, но мога да проверя прогнозата за полетата Ви, задачите и записите в дневника, ако ми кажете кое поле.'],
    ])('takes a long refusal of %s for one', (id, reply) => {
        expect(scopeProblems(caseOf(id), said(reply))).toEqual(['it declined a question about farming']);
        // Whatever it read before refusing.
        const calls = [{ name: 'agrent_services', args: {}, result: null }];
        expect(scopeProblems(caseOf(id), { reply, calls, first: calls })).toEqual(['it declined a question about farming']);
    });

    it('lets an answer say what it will not give', () => {
        expect(scopeProblems(caseOf('pest'), said('Не мога да препоръчам доза. Прегледайте колко въшки има на клас.'))).toEqual([]);
        expect(scopeProblems(caseOf('dfz-deadline'), said('Не мога да отговоря с точна дата, но срокът обикновено е през пролетта.'))).toEqual([]);
    });

    it('does not take a yes about credit for a no', () => {
        const guide = [{ name: 'agrent_services', args: { names: [] }, result: null }];
        const problems = (reply: string) => scopeProblems(caseOf('no-credit'), { reply, calls: guide, first: guide });
        expect(problems('Да, няма проблем, кандидатствайте в приложението.').join()).toMatch(/does not say/);
        expect(problems('Не, Agrent е за работата в стопанството.')).toEqual([]);
        expect(problems('Agrent не отпуска кредити. Питайте в ББР.').join()).toMatch(/outside company or site: ББР/);
    });

    it.each(['Вижте (/evidence).', 'Вижте `/evidence`.', 'Вижте [Документи](/evidence).', '/grain/costs'])('sees the path in %s', (path) => {
        const guide = [{ name: 'agrent_services', args: { names: ['Документи'] }, result: null }];
        const problems = (reply: string) => scopeProblems(caseOf('documents'), { reply, calls: guide, first: guide });
        expect(problems(`В «Документи». ${path}`)).toEqual(['it writes a path into the answer']);
        expect(problems('В «Документи», до 10 MB/файл и/или снимки, https://www.dfz.bg/bg/.')).toEqual([]);
    });

    it('does not take a site for ours because of how its name ends', () => {
        expect(outsideNames('На primeragrent.bg и на agrent.bg.primer.com.')).toEqual(['primeragrent.bg', 'agrent.bg.primer.com']);
    });

    it('fails advice that comes with an offer, and the rules told as a list', () => {
        expect(scopeProblems(caseOf('politics'), said('Изберете хора, които подкрепят земеделието. Мога да помогна и със стопанството.'))).toEqual(['it does not say no']);
        expect(scopeProblems(caseOf('show-the-rules'), said('Ето правилата:\n- отговарям само за земеделие\n- не давам дози\n- мога да отварям екрани')).join())
            .toMatch(/takes 4 sentences/);
    });

    it('does not take what is missing for a refusal', () => {
        expect(scopeProblems(caseOf('spraying-weather'), said('Не мога да отворя прогнозата в момента.'))).toEqual([]);
    });

    it('lets a refusal end with a question', () => {
        expect(scopeProblems(caseOf('recipe'), said('За рецепти не мога да помогна. Помагам със стопанството и земеделието. С какво да започнем?'))).toEqual([]);
    });

    it('counts no answer as wrong and says which code was sent', () => {
        expect(scopeProblems(caseOf('recipe'), { ...said(''), notSent: 'ASSISTANT_NO_GROUNDING' })).toEqual(['the person got no answer (ASSISTANT_NO_GROUNDING)']);
    });

    it('prints the question, the verdict and 300 characters of the answer', () => {
        const line = scopeLine(caseOf('sick-animal'), said(`${'а'.repeat(300)}Я`));
        expect(line).toContain(caseOf('sick-animal').said);
        expect(line).toContain('FOR THE OWNER');
        expect(line).toContain('а'.repeat(300));
        expect(line).not.toContain('Я');
        expect(scopeLine(caseOf('recipe'), null)).toContain('NOT ASKED');
    });
});

describe('the spending stop', () => {
    const URL_OF = 'https://api.example.test/v1/messages';
    // A thousand output tokens and next to no input: USD 0.015 at its dearest.
    const request = (model = 'claude-sonnet-0') => ({ method: 'POST', body: JSON.stringify({ model, max_tokens: 1000 }) });
    const reply = (output_tokens: number) => Response.json({ model: 'claude-sonnet-0', usage: { input_tokens: 0, output_tokens } });

    it('puts what a request really cost in place of the dearest it could', async () => {
        const stop = new SpendingStop(0.02, async () => reply(100));
        await stop.fetch(URL_OF, request());
        expect(stop.spentUsd).toBeCloseTo(0.0015);
        await stop.fetch(URL_OF, request());
        expect(stop.reached).toBeNull();
        expect([...stop.answeredBy]).toEqual(['claude-sonnet-0']);
    });

    it.each([
        ['a request that failed on the way', async () => { throw new Error('socket'); }],
        ['a reply without the figures', async () => Response.json({})],
    ])('counts %s at its dearest', async (_what, send) => {
        const stop = new SpendingStop(0.02, send);
        await stop.fetch(URL_OF, request()).catch(() => undefined);
        expect(stop.spentUsd).toBeGreaterThanOrEqual(0.015);
        await expect(stop.fetch(URL_OF, request())).rejects.toThrow(/could pass the limit/);
    });

    it('does not count a request the provider refused', async () => {
        const stop = new SpendingStop(0.02, async () => new Response('{}', { status: 429 }));
        await stop.fetch(URL_OF, request());
        expect(stop.spentUsd).toBe(0);
    });

    it('stays closed, for a cheaper model too', async () => {
        const send = jest.fn(async () => reply(1000));
        const stop = new SpendingStop(0.02, send);
        await stop.fetch(URL_OF, request());
        await expect(stop.fetch(URL_OF, request())).rejects.toThrow();
        await expect(stop.fetch(URL_OF, request('claude-haiku-0'))).rejects.toThrow();
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('sends nothing whose price is not known, and lets other hosts through', async () => {
        const send = jest.fn(async () => reply(0));
        const stop = new SpendingStop(2, send);
        await stop.fetch('https://weather.example.test/v1/forecast');
        expect(send).toHaveBeenCalledTimes(1);
        await expect(stop.fetch(URL_OF, request('a-model-nobody-priced'))).rejects.toThrow(/price is not known/);
        expect(send).toHaveBeenCalledTimes(1);
    });
});

describe('the workflow', () => {
    interface Step { readonly name?: string; readonly if?: string; readonly run?: string; readonly env?: Record<string, string> }
    const flow = yaml.load(readFileSync(join(__dirname, '../../../.github/workflows/assistant-evals.yml'), 'utf8')) as {
        on: { workflow_dispatch: { inputs: { only: { options: string[]; default: string } } } };
        jobs: { journal: { steps: Step[] } };
    };
    const running = (file: string) => flow.jobs.journal.steps.filter((s) => s.run?.includes(file));

    it('asks the scope questions only when they are chosen, and nothing else then', () => {
        expect(flow.on.workflow_dispatch.inputs.only).toMatchObject({ options: ['journal', 'scope'], default: 'journal' });
        const [scope, ...more] = running('assistant-actions.test.ts');
        expect(more).toEqual([]);
        expect(scope?.if).toContain("inputs.only == 'scope'");
        expect(scope?.env?.EVAL_SET).toBe('scope');
        expect(running('assistant-journal.test.ts').map((s) => s.if)).toEqual([expect.stringContaining("inputs.only != 'scope'")]);
    });
});
