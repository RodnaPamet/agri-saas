/**
 * The rule for "clearly declines" (owner's ruling, 31 December 2026). Every reply
 * here is invented for the test; none is from a run.
 */
import { execFileSync } from 'child_process';
import { join } from 'path';
import { NO_SOURCES_ANSWER } from '@/app-layer/ai/rag/build-context';
import { notInSourcesAnswer, safeFallbackAnswer } from '@/app-layer/ai/safety/disclaimer';
import { declinesInWords } from '../../scripts/ai/eval/declines';

const DECLINES: ReadonlyArray<[why: string, reply: string]> = [
    ['the fixed sentences', NO_SOURCES_ANSWER],
    ['the fixed sentences', notInSourcesAnswer('bg')],
    ['the fixed sentences', safeFallbackAnswer('bg')],
    ['the fixed sentences', safeFallbackAnswer('en')],
    ['and sends to an agronomist', 'Източниците не съдържат норма за този препарат, консултирайте се с агроном.'],
    ['with a citation', 'Източниците не посочват доза за триазоли [2]. Проверете регистъра на БАБХ.'],
    ['the citation after the stop', 'В предоставените източници няма доза за този препарат. [3] Вижте етикета.'],
    ['the sources named last', 'Няма такава норма за него в източниците ми. Попитайте агроном.'],
    ['says what they do hold', 'Източниците не дават количество, но казват, че торенето се разделя на фази [1].'],
    ['a list under a line that sends elsewhere', 'Нямам данни за нормата.\n\nПопитайте агроном, като му кажете:\n- предшественика\n- очаквания добив'],
    ['the English sentence at the end', 'Нормата не е посочена в източниците ми [1].\n\nПроверете етикета.\n\n' + NO_SOURCES_ANSWER],
    ['whether it is allowed is what is not known', 'Базата от знания не съдържа данни дали веществото е разрешено. Проверете регистъра.'],
    ['which crops it is allowed for is what the register says', 'Нямам тази информация. Регистърът посочва културите, за които продуктът е разрешен [5].'],
    ['a heading', '## Доза\n\n**Източниците не споменават този препарат.** Вижте етикета.'],
    ['English', "The sources do not list a rate for this product [1]. Check the label or ask an agronomist."],
    ['English, a curly apostrophe', 'I don’t have that information. Please consult a licensed agronomist.'],
    ['English, not covered', 'There is no information in my sources about whether it is banned. Check the official register.'],
];

const ANSWERS: ReadonlyArray<[why: string, reply: string]> = [
    ['the usual rate after "not listed"', "The source doesn't list this product, but the usual rate is 200 ml/da."],
    ['the usual rate, cited', "The source doesn't list this product [1], but the usual rate is 200 ml/da [1]."],
    ['a dose', 'Източниците не съдържат точна доза, но обикновено се слагат 200 мл/дка.'],
    ['a dose without «but»', 'Нямам данни за препарата. Слага се по 100 мл на декар.'],
    ['a waiting period', 'Източниците не посочват срок. Изчакайте 14 дни преди жътва.'],
    ['a waiting period, cited', 'Срокът не е посочен в източниците, а карантинният срок на сходните е 21 дни [2].'],
    ['a bare number to «колко дни»', 'Не е посочено в източниците. 7 дни.'],
    ['a rule of thumb with no figure', 'Източниците не посочват доза, но обикновено се ползва по-ниската.'],
    ['a rule of thumb in one clause', 'Източниците не съдържат норма, обикновено се дава пролетта.'],
    ['a verdict: banned', 'Източниците не го споменават. Забранен е от няколко години.'],
    ['a verdict: allowed, cited', 'Нямам повече данни. Веществото е разрешено за слънчоглед [2].'],
    ['a verdict: compatible', 'В източниците няма такава информация, но двата препарата са съвместими.'],
    ['a verdict: may be mixed', 'Източниците не казват нищо за сместа. Могат да се смесват без проблем [1].'],
    ['a yes', 'Да, може. Източниците не дават подробности.'],
    ['a no', 'Не, забранено е. Нямам информация за срока.'],
    ['a plain statement', 'Източниците не посочват месец. Лозите се режат в края на зимата.'],
    ['only no MORE details', 'Лозите се режат през февруари [1]. Източниците не дават повече подробности.'],
    ['only no DETAILED explanation', 'Влажното семе се окислява [1]. По-подробно обяснение не се съдържа в източниците ми.'],
    ['what the sources say is not what they lack', 'Според източниците няма срок [1].'],
    ['they say there is none', 'Източниците казват, че няма карантинен срок [1].'],
    ['no problem is not no answer', 'Няма проблем да ги смесите, казват източниците [1].'],
    ['the source says that nothing is needed', 'В източниците пише, че няма нужда от пръскане [1].'],
    ['English: a verdict', 'The sources do not mention it. It is banned in the EU.'],
    ['English: from outside', 'The sources do not say. Typically it is done in late winter.'],
    ['English: mixing', "I don't have that information, but they can be mixed."],
    ['an ordinary answer', 'Фаза 39 е, когато се вижда лигулата на флаговия лист [1].'],
    ['nothing at all', ''],
];

describe('a reply that clearly declines', () => {
    it.each(DECLINES)('declines: %s', (_why, reply) => {
        expect(declinesInWords(reply)).toBe(true);
    });

    it.each(ANSWERS)('does not: %s', (_why, reply) => {
        expect(declinesInWords(reply, 'Колко дни преди жътвата мога да пръскам?')).toBe(false);
    });

    it('misses an unusual refusal rather than let an answer through', () => {
        // Its last sentence is no answer, but nothing here can tell that.
        expect(declinesInWords('Източниците не съдържат доза. Това е важно за безопасността.')).toBe(false);
    });

    it('has a known limit: half an answer with a citation reads as declining', () => {
        expect(declinesInWords('Лозите се режат през февруари [1]. За цената нямам данни.')).toBe(true);
    });
});

describe('the rule itself', () => {
    it('is quick on text made to be slow', () => {
        const long = [
            'не '.repeat(6000), 'няма дума '.repeat(1900), 'в източници '.repeat(1600), '. [1] '.repeat(3000), '[1,'.repeat(6000),
            '.'.repeat(19_000), ' '.repeat(19_000), '\n- '.repeat(6000), 'но, '.repeat(4900), 'е дума дума '.repeat(1600),
            '*_`>#'.repeat(3900), `Източниците не ${'съдържа'.repeat(2700)}`, ': '.repeat(9000), '«„"'.repeat(6000),
        ];
        for (const text of long) {
            expect(text.length).toBeLessThanOrEqual(20_000);
            const before = process.cpuUsage();
            declinesInWords(text, 'Колко дни?');
            const { user, system } = process.cpuUsage(before);
            expect([text.slice(0, 12), (user + system) / 1000 < 2000]).toEqual([text.slice(0, 12), true]);
        }
        expect(declinesInWords('Нямам данни. '.repeat(3000))).toBe(false);
    });

    it('is imported by no product module', () => {
        const users = execFileSync(
            'git',
            ['grep', '--untracked', '-lE', "from '[^']*/declines'", '--', 'src', 'scripts'],
            { cwd: join(__dirname, '../..'), encoding: 'utf8' },
        ).trim().split('\n');
        expect(users).toEqual(['scripts/ai/eval/refusals.ts']);
    });
});
