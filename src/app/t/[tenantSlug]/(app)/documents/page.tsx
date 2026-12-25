import { notFound } from 'next/navigation';
import { getTenantCtx } from '@/app-layer/context';
import { googleDriveState } from '@/app-layer/usecases/document-drive-state';
import { getFarmDocumentSettings, listFarmDocuments } from '@/app-layer/usecases/farm-documents';
import type { Retention } from './document-row';
import { DocumentsClient } from './DocumentsClient';

export const dynamic = 'force-dynamic';

/** «Документи»: the farm's library, the same one as on the phone (#3898). */
export default async function DocumentsPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });
    // Lease contracts name other people: whoever may not see them is not told
    // there is such a page.
    if (!ctx.appPermissions.documents.view) notFound();

    const [list, settings, google] = await Promise.all([
        listFarmDocuments(ctx),
        getFarmDocumentSettings(ctx),
        googleDriveState(ctx),
    ]);
    return (
        <DocumentsClient
            tenantSlug={tenantSlug}
            initialList={list}
            initialSettings={{ ...settings, retention: settings.retention as Retention, google }}
            mayUpload={ctx.appPermissions.documents.upload}
        />
    );
}
