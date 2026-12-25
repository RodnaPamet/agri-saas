import { SkeletonDataTable, SkeletonPageHeader } from '@/components/ui/skeleton';
import { getTranslations } from 'next-intl/server';

export default async function DocumentsLoading() {
    const t = await getTranslations('documents');
    return (
        <div className="space-y-section animate-fadeIn" aria-busy="true" aria-label={t('loading')}>
            <SkeletonPageHeader />
            <SkeletonDataTable rows={6} cols={5} />
        </div>
    );
}
