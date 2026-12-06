/**
 * Our topics for МЗХ's publications (#3390, owner ruling 2026-12-06).
 *
 * The phone's «МЗХ» page lists the last hundred documents and lets a farmer
 * narrow them by topic. The topics are OURS, not МЗХ's — the ministry files
 * by series (a technology card, the weekly operational analysis), which is
 * how it publishes rather than what a farmer is looking for. The owner chose
 * four, specific to МЗХ, over reusing the news topics.
 *
 * ## Worked out when read, not stored
 *
 * A document's topics are derived from its series, title and summary every
 * time the list is read. Nothing is written, so there is no column to
 * backfill and no job to rerun when a rule improves: the next read tags
 * every row, the oldest included, by the rules as they are now. A hundred
 * rows of a few sentences each is nothing to scan.
 *
 * ## Two sources, either is enough
 *
 * - The SERIES is a strong first guess — every coupled-support document is
 *   about subsidies, every technology card about growing.
 * - KEYWORDS in the title and the summary add the rest: an ordinance on
 *   coupled support is also legislation. Matching is on lower-cased
 *   Bulgarian STEMS («плащан» finds «плащания» and «плащане»), because МЗХ's
 *   titles inflect freely.
 *
 * A document may carry several topics or none. None is an honest answer: a
 * document no rule recognises shows under «Всички» only, never under a
 * topic it was guessed into.
 *
 * ## Names from the catalogue
 *
 * A topic's NAME is `mzhDiscovery.topics.<key>` in `messages/{bg,en}/app.json`,
 * beside the series' names, resolved as `mzhSeriesLabel` resolves those —
 * never a literal here, so the four names are translated like every other
 * string and the no-hard-coded-copy ratchet holds.
 *
 * @module lib/sources/mzh-topics
 */
import type { Locale } from '@/lib/i18n/locales';
import { translateFor } from '@/lib/i18n/server-messages';

/** A topic: the key the phone filters by, and the name it shows. */
export interface MzhTopic {
    readonly key: string;
    readonly label: string;
}

interface TopicRule {
    readonly key: string;
    /** Series whose every document carries this topic. */
    readonly series: readonly string[];
    /** Lower-case stems; one found in the title or summary carries it. */
    readonly stems: readonly string[];
}

/**
 * The catalogue, in the order the phone offers the chips. The names are the
 * owner's words (2026-12-06), in the message catalogue.
 */
const RULES: readonly TopicRule[] = [
    {
        key: 'subsidies',
        series: ['coupled-support', 'support-news'],
        stems: [
            'субсиди', 'плащан', 'подпомаган', 'дфз', 'фонд „земеделие', 'фонд "земеделие', 'обвързан',
            'де минимис', 'държавна помощ', 'интервенци', 'сепп', 'преходна национална помощ', 'кампания за директни',
        ],
    },
    {
        key: 'technology',
        series: ['technology-card', 'integrated-production'],
        stems: [
            'технологичн', 'интегрирано производство', 'растителна защита', 'сеитб', 'торен', 'сорт',
            'агротехни', 'отглежда', 'вредител', 'болест', 'напояван', 'растениевъдств',
        ],
    },
    {
        key: 'markets',
        series: ['operativen-analiz', 'agraren-doklad'],
        stems: [
            'пазар', 'цени', 'цена', 'анализ', 'доклад', 'износ', 'внос', 'реколт', 'добив', 'баланс',
            'изкупни', 'търговия',
        ],
    },
    {
        key: 'legislation',
        series: ['naredba', 'proekt-na-akt'],
        stems: [
            'наредб', 'закон', 'регламент', 'постановлени', 'обществено обсъждане', 'обществени консултации',
            'проект на', 'изменение и допълнение', 'указани', 'заповед',
        ],
    },
];

/** The keys, in the order to offer them; the schema's enum. */
export const MZH_TOPIC_KEYS = RULES.map((r) => r.key) as [string, ...string[]];

export function mzhTopicKey(topic: string): string {
    return `mzhDiscovery.topics.${topic}`;
}

/**
 * The topics with their names, in the order to offer them. A name the
 * catalogue lacks comes back as the key, as a series' does — a test holds
 * every key named in both locales.
 */
export async function mzhTopics(
    locale: Locale = 'bg',
    translate: typeof translateFor = translateFor,
): Promise<MzhTopic[]> {
    return Promise.all(
        MZH_TOPIC_KEYS.map(async (key) => {
            const name = await translate(locale, mzhTopicKey(key));
            return { key, label: name === mzhTopicKey(key) ? key : name };
        }),
    );
}

/**
 * A document's topics, in catalogue order: those its series implies, and
 * those a stem in its title or summary names. Empty when nothing matches.
 */
export function mzhTopicsFor(doc: {
    series: string;
    title: string | null;
    summary: string | null;
}): string[] {
    const text = [doc.title, doc.summary].filter(Boolean).join(' ').toLocaleLowerCase('bg');
    return RULES.filter(
        (rule) => rule.series.includes(doc.series) || rule.stems.some((stem) => text.includes(stem)),
    ).map((rule) => rule.key);
}
