import { getLocale, getTranslations } from 'next-intl/server';
import { getTenantCtx } from '@/app-layer/context';
import { getSoilGuide, getSoilGuideGroups } from '@/app-layer/usecases/knowledge';
import { soilLanguage } from '@/lib/knowledge/soil-guide';
import { Explained } from '@/components/ui/explained';
import { Heading, TextLink } from '@/components/ui/typography';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';

export const dynamic = 'force-dynamic';

/**
 * «Почва» — the soil section of the knowledge base (owner, 2026-11-26).
 *
 * A server component over the code module `@/lib/knowledge/soil-guide`, which
 * the phone and the assistant's `soil_guide` tool read too. One page with a
 * table of contents and an anchor per topic, like the satellite guide, but
 * with no fetch and no fallback: the content ships with the build, so there
 * is no state in which it is missing.
 *
 * Each topic lists its sources with a link to the full document, because
 * these are summaries — a farmer acting on a distance or a date should be able
 * to read the rule itself.
 *
 * Browsed by SUBJECT (owner, 2026-12-17): the index at the top is the eight
 * groups, each listing its topics, and the page reads group by group with a
 * way back to the index after each. Nothing is collapsed — a topic reached
 * by its anchor must be readable at once, and find-in-page must see it.
 */
export default async function SoilGuidePage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });
    const language = soilLanguage(await getLocale());
    const sections = getSoilGuide(ctx, language);
    const groups = getSoilGuideGroups(ctx, language);
    const byId = new Map(sections.map((s) => [s.id, s]));
    const t = await getTranslations('soilGuide');
    const knowledgeHref = `/t/${encodeURIComponent(tenantSlug)}/knowledge`;

    return (
        <div className="mx-auto w-full max-w-3xl space-y-section px-4 py-6">
            <div className="space-y-default">
                <PageBreadcrumbs items={[{ label: t('breadcrumbParent'), href: knowledgeHref }, { label: t('title') }]} />
                <Explained title={<Heading level={1}>{t('title')}</Heading>} name={t('title')}>
                    {t('intro')}
                </Explained>
                <p className="max-w-prose text-xs text-content-subtle">{t('disclaimer')}</p>
            </div>

            <nav
                id="soil-index"
                aria-label={t('tocLabel')}
                className="scroll-mt-24 rounded-lg border border-border-subtle bg-bg-muted p-4"
            >
                <p className="mb-3 text-xs font-medium uppercase tracking-wide text-content-subtle">{t('tocLabel')}</p>
                <ul className="grid gap-default sm:grid-cols-2">
                    {groups.map((g) => (
                        <li key={g.id} className="min-w-0 space-y-tight">
                            <TextLink tone="link" href={`#group-${g.id}`} className="font-medium">
                                {g.title}
                            </TextLink>
                            <ul className="space-y-tight pl-3 text-sm">
                                {g.sectionIds.map((id) => (
                                    <li key={id}>
                                        <TextLink tone="link" href={`#${id}`}>
                                            {byId.get(id)?.title}
                                        </TextLink>
                                    </li>
                                ))}
                            </ul>
                        </li>
                    ))}
                </ul>
            </nav>

            <div className="space-y-section">
                {groups.map((g) => (
                    <section key={g.id} id={`group-${g.id}`} className="scroll-mt-24 space-y-section">
                        <div className="space-y-tight border-b border-border-subtle pb-2">
                            <Heading level={2}>{g.title}</Heading>
                            <p className="max-w-prose text-sm text-content-muted">{g.intro}</p>
                        </div>
                        {g.sectionIds.map((id) => {
                            const s = byId.get(id);
                            if (!s) return null;
                            return (
                                <section key={s.id} id={s.id} className="scroll-mt-24 space-y-default">
                                    <Heading level={3}>{s.title}</Heading>
                                    <p className="max-w-prose text-content-muted">{s.summary}</p>
                                    <ul className="max-w-prose list-disc space-y-tight pl-5">
                                        {s.points.map((point) => (
                                            <li key={point}>{point}</li>
                                        ))}
                                    </ul>
                                    <div className="space-y-tight">
                                        <Heading level={3} as="h4">{t('sources')}</Heading>
                                        <ul className="space-y-tight text-sm">
                                            {s.sources.map((src) => (
                                                <li key={src.id}>
                                                    <TextLink tone="link" href={src.url} target="_blank" rel="noopener noreferrer">
                                                        {src.title}
                                                    </TextLink>
                                                    <span className="text-content-muted">
                                                        {t('sourceMeta', { publisher: src.publisher, year: String(src.year) })}
                                                    </span>
                                                </li>
                                            ))}
                                        </ul>
                                    </div>
                                </section>
                            );
                        })}
                        <p className="text-sm">
                            <TextLink tone="link" href="#soil-index">
                                {t('backToIndex')}
                            </TextLink>
                        </p>
                    </section>
                ))}
            </div>
        </div>
    );
}
