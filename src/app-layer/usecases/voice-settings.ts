/**
 * The farm's own switches for the voice (#3902; owner, 2026-12-26).
 *
 * - Dictation is ON unless an owner or an admin turns it off. Each person still
 *   agrees before their first recording.
 * - The AI voice, which reads the assistant's answers aloud, is OFF until one of
 *   them turns it on.
 *
 * Both send something of the farm to the speech service, which is the farm's to
 * stop and not only the person's who is speaking. Kept on
 * `TenantModuleSettings`, beside the other per-farm switches; a farm with no row
 * has the defaults.
 */
import type { RequestContext } from '@/app-layer/types';
import { logEvent } from '@/app-layer/events/audit';
import { assertCanAdmin, assertCanRead } from '@/app-layer/policies/common';
import { ModuleSettingsRepository } from '@/app-layer/repositories/ModuleSettingsRepository';
import { runInTenantContext } from '@/lib/db-context';

export interface VoiceSettings {
    /** Dictation. */
    enabled: boolean;
    /** The answers read aloud. */
    aiVoice: boolean;
}

const of = (row: { voiceEnabled: boolean; aiVoiceEnabled: boolean } | null): VoiceSettings => ({
    enabled: row?.voiceEnabled ?? true,
    aiVoice: row?.aiVoiceEnabled ?? false,
});

export async function voiceSettings(ctx: RequestContext): Promise<VoiceSettings> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => of(await ModuleSettingsRepository.get(db, ctx)));
}

/** What is not named stays as it is. */
export async function setVoiceSettings(ctx: RequestContext, change: Partial<VoiceSettings>): Promise<VoiceSettings> {
    assertCanAdmin(ctx);
    const after = {
        ...(change.enabled === undefined ? {} : { voiceEnabled: change.enabled }),
        ...(change.aiVoice === undefined ? {} : { aiVoiceEnabled: change.aiVoice }),
    };
    const said = [
        change.enabled === undefined ? null : `Dictation turned ${change.enabled ? 'on' : 'off'}`,
        change.aiVoice === undefined ? null : `AI voice turned ${change.aiVoice ? 'on' : 'off'}`,
    ].filter(Boolean).join('; ');
    return runInTenantContext(ctx, async (db) => {
        const row = await ModuleSettingsRepository.setVoice(db, ctx, after);
        await logEvent(db, ctx, {
            action: 'TENANT_MODULES_UPDATED',
            entityType: 'TenantModuleSettings',
            entityId: row.id,
            details: said,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'TenantModuleSettings',
                operation: 'updated',
                after,
                summary: 'Voice settings updated',
            },
        });
        return of(row);
    });
}
