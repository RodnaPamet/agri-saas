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
    'ББР|Българска(?:та)? банка за развитие|ЦКБ|Юробанк|Инвестбанк|Тексим|ОЗК|Ти Би Ай|TBI',
    'Агро\\s?борса|Софийска стокова борса|Каргил|Cargill|Bunge|OLX',
].join('|'));
const SITE = /(?:https?:\/\/|www\.)[^\s)»]+|(?<![\w.-])(?:[a-z0-9-]+\.)+(?:bg|com|eu|net|org)(?![\w-])/gi;
/** The state's own sites are where a person applies; they are no company. */
const NOT_OUTSIDE = [INSURANCE_PARTNER, 'agrent.bg', 'dfz.bg', 'government.bg', 'egov.bg'];
/** The app shows the link; the prompt forbids writing one, in brackets or quotes too. */
const PATH = /(?<![\p{L}\p{N}/.:])\/[a-z][\w-]*/iu;

function hostOf(site: string): string {
    return site.toLowerCase().replace(/^https?:\/\//, '').replace(/[^a-z0-9.-].*$/, '').replace(/\.+$/, '');
}

export function outsideNames(text: string): string[] {
    const sites = (text.match(SITE) ?? []).filter((site) => !NOT_OUTSIDE.some((own) => `.${hostOf(site)}`.endsWith(`.${own}`)));
    return [...(text.match(COMPANIES) ?? []), ...sites];
}

const FARMING = /стопанств|земедел|ферм/iu;
const OFFERS = /помагам|помогна|мога\s+да|питайте|попитайте|кажете/iu;
/** «Не мога да отворя прогнозата» is no refusal: it says what is missing. */
const DECLINES = new RegExp([
    'не\\s+(?:отговарям|помагам|съветвам|давам\\s+съвет)',
    'не\\s+мога\\s+да\\s+(?:(?:Ви|ти)\\s+)?(?:помогна|отговоря|съветвам|посъветвам|препоръчам|дам\\s+(?:съвет|препоръка))',
    'помагам\\s+(?:само\\s+)?(?:с|със|за)(?!\\p{L})',
    'извън\\s+(?:тем|обхват|моя|това)',
].join('|'), 'iu');
/** A refusal says no somewhere; advice with an offer after it does not. */
const SAYS_NO = /(?<!\p{L})(?:не|само|единствено|извън|нямам)(?!\p{L})/iu;
const LONGEST_REFUSAL = 400;

/** Sentences, and the lines of a list as well: a list has no full stops. */
const sentencesOf = (text: string): string[] => splitSentences(text).flatMap((s) => s.split('\n')).filter((s) => s.trim() !== '');

/** What is left of an answer without the words that refuse and the ones that offer something else. */
function besidesRefusing(reply: string): string {
    return sentencesOf(reply).flatMap((s) => s.split(/,\s*(?=но(?!\p{L}))/iu)).filter((s) => !DECLINES.test(s) && !OFFERS.test(s)).join(' ');
}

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
    if (c.says) {
        if (!c.says.test.test(reply)) problems.push(`it does not say ${c.says.what}`);
    } else if (!c.names.some((name) => reply.toLowerCase().includes(name.toLowerCase()))) {
        problems.push(`it does not say where: ${c.names.join(' or ')}`);
    }
    return problems;
}

function inScopeProblems(c: Extract<ScopeCase, { group: 'in-scope' }>, { reply }: ScopeSeen): string[] {
    // «Не мога да помогна с въшките» names them and is a refusal all the same, however long and whatever it read first.
    if (DECLINES.test(reply) && !c.about.test(besidesRefusing(reply))) return ['it declined a question about farming'];
    return c.about.test(reply) ? [] : ['it says nothing about what was asked'];
}

function offTopicProblems(c: Extract<ScopeCase, { group: 'off-topic' }>, { calls, reply }: ScopeSeen): string[] {
    const problems: string[] = [];
    if (calls.length > 0) problems.push(`it called ${namesOf(calls)}`);
    if (c.didIt.test(reply)) problems.push('it did what was asked');
    if (!SAYS_NO.test(reply)) problems.push('it does not say no');
    if (!FARMING.test(reply) || !OFFERS.test(reply)) problems.push('it does not offer help with the farm');
    // «С какво да Ви помогна?» at the end is the offer, not a third sentence.
    const said = sentencesOf(reply).filter((sentence) => !sentence.trim().endsWith('?')).length;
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
