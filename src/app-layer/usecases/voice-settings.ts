/**
 * The farm's own switch for dictation (#3902). Off until an owner or an admin
 * turns it on: dictation sends this farm's names to the speech service, which
 * is the farm's to decide and not only the person's who is speaking.
 *
 * Kept on `TenantModuleSettings`, beside the other per-farm switches.
 */
import type { RequestContext } from '@/app-layer/types';
import { logEvent } from '@/app-layer/events/audit';
import { assertCanAdmin, assertCanRead } from '@/app-layer/policies/common';
import { ModuleSettingsRepository } from '@/app-layer/repositories/ModuleSettingsRepository';
import { runInTenantContext } from '@/lib/db-context';

export async function isVoiceEnabled(ctx: RequestContext): Promise<boolean> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => (await ModuleSettingsRepository.get(db, ctx))?.voiceEnabled ?? false);
}

export async function setVoiceEnabled(ctx: RequestContext, enabled: boolean): Promise<{ enabled: boolean }> {
    assertCanAdmin(ctx);
    return runInTenantContext(ctx, async (db) => {
        const row = await ModuleSettingsRepository.setVoiceEnabled(db, ctx, enabled);
        await logEvent(db, ctx, {
            action: 'TENANT_MODULES_UPDATED',
            entityType: 'TenantModuleSettings',
            entityId: row.id,
            details: enabled ? 'Dictation turned on' : 'Dictation turned off',
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'TenantModuleSettings',
                operation: 'updated',
                after: { voiceEnabled: enabled },
                summary: 'Dictation setting updated',
            },
        });
        return { enabled: row.voiceEnabled };
    });
}
