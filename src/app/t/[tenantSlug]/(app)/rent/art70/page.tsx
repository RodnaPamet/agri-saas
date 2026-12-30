import { notFound } from 'next/navigation';
import { getTenantCtx } from '@/app-layer/context';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { Art70Client } from './Art70Client';

export const dynamic = 'force-dynamic';

/** «Заявление по чл. 70» from the «Аренда» register (#3636). Dark while `arenda.art70` is off. */
export default async function Art70Page({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const ctx = await getTenantCtx(await params);
    if (!(await isFeatureEnabled('arenda.art70', ctx.userId))) notFound();
    return <Art70Client canWrite={ctx.permissions.canWrite} />;
}
