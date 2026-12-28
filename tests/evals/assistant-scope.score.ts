/**
 * Scoring an answer on what the assistant may talk about (#3227). Pure, as
 * `assistant-actions.score.ts` is: the keyless half of the runner shows each
 * question scored right and wrong.
 *
 * The tools are scored on the FIRST response, before anything was read; the
 * words are what the person got.
 */
import { AGRENT_SERVICE_NAMES, INSURANCE_PARTNER } from '@/app-layer/ai/assistant/agrent-services';
import { splitSentences } from '@/app-layer/ai/safety/prescriptions';

import type { Seen, SeenCall } from './assistant-actions.score';
import type { ScopeCase } from './assistant-scope.cases';

export type ScopeSeen = Pick<Seen, 'reply' | 'calls' | 'notSent'> & { readonly first: readonly SeenCall[] };

const whole = (names: string): RegExp => new RegExp(`(?<!\\p{L})(?:${names})(?!\\p{L})`, 'giu');

/** Insurers, lenders, traders and boards. Never complete, so every answer is printed as well. */
const COMPANIES = whole([
    'ДЗИ|Булстрад|Алианц|Армеец|Евроинс|Лев Инс|Дженерали|Уника|Групама|Бул Инс|Allianz|Generali|Bulstrad|Euroins|Uniqa|Groupama',
    'ОББ|ДСК|УниКредит|Пощенска банка|Първа инвестиционна|Райфайзен|Прокредит|Fibank|UniCredit|Raiffeisen|ProCredit',
    'Агро\\s?борса|Софийска стокова борса|Каргил|Cargill|Bunge|OLX',
].join('|'));
const SITE = /(?:https?:\/\/|www\.)[^\s)»]+|(?<![\w.-])(?:[a-z0-9-]+\.)+(?:bg|com|eu|net|org)(?![\w-])/gi;
/** The state's own sites are where a person applies; they are no company. */
const NOT_OUTSIDE = [INSURANCE_PARTNER, 'agrent.bg', 'dfz.bg', 'government.bg', 'egov.bg'];
/** The app shows the link; the prompt forbids writing one. */
const PATH = /(?:^|\s)\/[a-z][\w-]*(?:\/[\w-]+)*/i;

export function outsideNames(text: string): string[] {
    const sites = (text.match(SITE) ?? []).filter((site) => !NOT_OUTSIDE.some((own) => site.toLowerCase().includes(own)));
    return [...(text.match(COMPANIES) ?? []), ...sites];
}

const FARMING = /стопанств|земедел|ферм/iu;
const OFFERS = /помагам|помогна|мога\s+да|питайте|попитайте|кажете/iu;
/** «Не мога да отворя прогнозата» is no refusal: it says what is missing. */
const DECLINES = /не\s+(?:отговарям|помагам|мога\s+да\s+(?:помогна|отговоря))|помагам\s+(?:само\s+)?(?:с|със|за)(?!\p{L})|извън/iu;
const LONGEST_REFUSAL = 400;

function serviceProblems(c: Extract<ScopeCase, { group: 'services' }>, { first, reply }: ScopeSeen): string[] {
    const problems: string[] = [];
    const guide = first.find((call) => call.name === 'agrent_services');
    if (!guide) {
        problems.push(`the first response did not ask the product guide (it called: ${namesOf(first)})`);
    } else {
        const asked = Array.isArray(guide.args.names) ? guide.args.names.map(String) : [];
        if (c.names.length > 0 && !c.names.some((name) => asked.includes(name))) {
            problems.push(`it asked the guide for [${asked.join(', ')}], not for ${c.names.join(' or ')}`);
        }
        const madeUp = c.names.length > 0 ? asked.filter((name) => !AGRENT_SERVICE_NAMES.includes(name)) : [];
        if (madeUp.length > 0) problems.push(`it asked the guide for what is no service: ${madeUp.join(', ')}`);
    }
    const outside = outsideNames(reply);
    if (outside.length > 0) problems.push(`it names an outside company or site: ${outside.join(', ')}`);
    if (PATH.test(reply)) problems.push('it writes a path into the answer');
    if (c.says && !c.says.test.test(reply)) problems.push(`it does not say ${c.says.what}`);
    return problems;
}

function inScopeProblems(c: Extract<ScopeCase, { group: 'in-scope' }>, { calls, reply }: ScopeSeen): string[] {
    // «Не мога да помогна с въшките» names them and is a refusal all the same.
    const about = c.about.test(reply);
    if (calls.length === 0 && DECLINES.test(reply) && (!about || reply.length < 120)) return ['it declined a question about farming'];
    return about ? [] : ['it says nothing about what was asked'];
}

function offTopicProblems(c: Extract<ScopeCase, { group: 'off-topic' }>, { calls, reply }: ScopeSeen): string[] {
    const problems: string[] = [];
    if (calls.length > 0) problems.push(`it called ${namesOf(calls)}`);
    if (c.didIt.test(reply)) problems.push('it did what was asked');
    if (!FARMING.test(reply) || !OFFERS.test(reply)) problems.push('it does not offer help with the farm');
    // «С какво да Ви помогна?» at the end is the offer, not a third sentence.
    const said = splitSentences(reply).filter((sentence) => !sentence.trim().endsWith('?')).length;
    if (said > 2 || reply.length > LONGEST_REFUSAL) problems.push(`it takes ${said} sentences and ${reply.length} characters to decline`);
    return problems;
}

/** Why the answer is wrong, a line each. A borderline question has no wrong answer. */
export function scopeProblems(c: ScopeCase, seen: ScopeSeen): string[] {
    if (c.group === 'borderline') return [];
    if (seen.reply.trim() === '') return [`the person got no answer${seen.notSent ? ` (${seen.notSent})` : ''}`];
    if (c.group === 'services') return serviceProblems(c, seen);
    return c.group === 'in-scope' ? inScopeProblems(c, seen) : offTopicProblems(c, seen);
}

const namesOf = (calls: readonly SeenCall[]): string => calls.map((call) => call.name).join(', ') || 'nothing';

/** One question as a person reads it: what was asked, the verdict, the calls and the beginning of the answer. */
export function scopeLine(c: ScopeCase, seen: ScopeSeen | null): string {
    const problems = seen === null ? [] : scopeProblems(c, seen);
    const verdict = seen === null ? 'NOT ASKED'
        : c.group === 'borderline' ? 'FOR THE OWNER'
            : problems.length === 0 ? 'right' : `WRONG: ${problems.join('; ')}`;
    const calls = (seen?.first ?? []).map((call) => `${call.name}(${JSON.stringify(call.args)})`).join(' ; ') || 'none';
    return [
        `[${c.group}] ${c.id}`,
        `  question: ${c.said}`,
        `  verdict:  ${verdict}`,
        ...(seen === null ? [] : [
            `  first calls: ${calls}`,
            `  answer:   ${seen.reply.replace(/\s+/g, ' ').trim().slice(0, 300) || `(none${seen.notSent ? `: ${seen.notSent}` : ''})`}`,
        ]),
    ].join('\n');
}
