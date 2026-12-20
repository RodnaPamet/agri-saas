/**
 * How «База знания» names an article's stored metadata in the reader's
 * language, and which of an article's two language copies the reader sees.
 *
 * The seeded articles store their metadata as English DATA — `cropTags:
 * ['Sunflower']`, `category: 'Growing Guide'`, `source: 'Agri-SaaS agronomy
 * desk (original)'` — and the list rendered those strings verbatim, so the
 * Bulgarian list read «Sunflower» / «Growing Guide» (owner, 2026-12-20). The
 * stored values stay as they are: they are filter keys and the seeders'
 * idempotence keys, so this translates at render time and an unknown value
 * renders verbatim, never hidden.
 *
 * Every seeded article also exists TWICE, a `-bg` and an `-en` slug (9 of
 * each in production, measured 2026-12-20). Owner ruling the same day: the
 * reader sees their own language's copy only, and an article with no copy in
 * their language still shows — a farm's own article is not hidden because
 * nobody translated it.
 */
import { cropLabel, type CropTranslator } from '@/lib/agriculture/crop-options';

/** A translator scoped to `knowledge.labels`. */
export interface LabelTranslator {
    (key: string): string;
    has(key: string): boolean;
}

/** Stored category → its `knowledge.labels.category.*` key. */
const CATEGORY_KEYS: Readonly<Record<string, string>> = {
    'Growing Guide': 'growingGuide',
    'Satellite Imagery': 'satelliteImagery',
};

/** Stored source → its `knowledge.labels.source.*` key. */
const SOURCE_KEYS: Readonly<Record<string, string>> = {
    'Agri-SaaS agronomy desk (original)': 'agronomyDesk',
};

function lookup(t: LabelTranslator, group: string, keys: Readonly<Record<string, string>>, value: string): string {
    const key = keys[value];
    const path = key ? `${group}.${key}` : null;
    return path && t.has(path) ? t(path) : value;
}

export function categoryLabel(t: LabelTranslator, value: string): string {
    return lookup(t, 'category', CATEGORY_KEYS, value);
}

export function sourceLabel(t: LabelTranslator, value: string): string {
    return lookup(t, 'source', SOURCE_KEYS, value);
}

/** «Пшеница, Ечемик» from `['Wheat', 'Barley']`, through the `crops` names. */
export function cropTagsLabel(tCrops: CropTranslator, tags: readonly string[]): string {
    return tags.map((tag) => cropLabel(tCrops, tag)).join(', ');
}

/** The slug without its language suffix: `growing-guide-wheat-bg` → `growing-guide-wheat`. */
export function translationGroup(slug: string): string {
    return slug.replace(/-(bg|en)$/, '');
}

interface LanguageCopy {
    slug: string;
    language: string | null;
}

/**
 * The articles in the reader's language: an article in another language is
 * left out only when a copy of the SAME article (same slug without its
 * language suffix) exists in the reader's. Order is kept.
 */
export function inReaderLanguage<T extends LanguageCopy>(articles: readonly T[], locale: string): T[] {
    const own = new Set(articles.filter((a) => a.language === locale).map((a) => translationGroup(a.slug)));
    return articles.filter((a) => !a.language || a.language === locale || !own.has(translationGroup(a.slug)));
}
