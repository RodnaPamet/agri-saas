import { HubPage } from '@/components/nav/hubs/HubPage';

/** ADR 0003 — a Layout-B hub. Gated on `nav.hub-trial`; see `HubPage`. */
export default async function HubConversationsPage({
    params,
}: {
    params: Promise<{ tenantSlug: string }>;
}) {
    const { tenantSlug } = await params;
    return <HubPage tenantSlug={tenantSlug} hub="conversations" />;
}
