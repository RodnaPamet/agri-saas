'use client';

/** «За застраховката»: what is paid, what is not, and the insurer's own pages. */
import { useTranslations } from 'next-intl';
import { Explained } from '@/components/ui/explained';
import { INSURANCE_FACTS, INSURER_DOCUMENTS } from '@/lib/insurance';

export function AboutInsurance() {
    const t = useTranslations('insurance');
    return (
        <Explained
            title={<span className="text-sm font-medium text-content-emphasis">{t('title')}</span>}
            name={t('title')}
        >
            <dl className="space-y-compact">
                {INSURANCE_FACTS.map((key) => (
                    <div key={key}>
                        <dt className="font-medium text-content-default">{t(`facts.${key}.title`)}</dt>
                        <dd>{t(`facts.${key}.text`)}</dd>
                    </div>
                ))}
            </dl>
            <ul className="mt-3 space-y-tight">
                {INSURER_DOCUMENTS.map(({ key, url }) => (
                    <li key={key}>
                        <a
                            href={url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-block py-1 text-content-emphasis underline"
                        >
                            {t(`documents.${key}`)}
                        </a>
                    </li>
                ))}
            </ul>
            <p className="mt-2">{t('source')}</p>
        </Explained>
    );
}
