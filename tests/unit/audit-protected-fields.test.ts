/**
 * An audit row never holds the value of a field we store encrypted.
 *
 * The population is DERIVED from the two manifests that decide what is
 * encrypted — `ENCRYPTED_FIELDS` and the PII map — so a field added to either
 * is under test the day it is declared, with no entry to remember here. Every
 * pair is pushed through the real writers with a fake transaction client that
 * records what would have been stored.
 */
import { protectedFieldsOf, redactProtectedValues, redactSensitiveFields } from '@/lib/audit-redact';
import { appendAuditEntry } from '@/lib/audit/audit-writer';
import { logEvent } from '@/app-layer/events/audit';
import { ENCRYPTED_FIELDS } from '@/lib/security/encrypted-fields';
import { PII_MANAGED_MODELS, _getPiiFieldMap } from '@/lib/security/pii-middleware';
import { makeRequestContext } from '../helpers/make-context';

const MARKER = 'synthetic-private-value-4711';

const PAIRS: Array<[model: string, field: string]> = [
    ...Object.entries(ENCRYPTED_FIELDS).flatMap(([model, fields]) =>
        fields.map((field): [string, string] => [model, field]),
    ),
    ...PII_MANAGED_MODELS.flatMap((model) =>
        (_getPiiFieldMap(model) ?? []).map((spec): [string, string] => [model, spec.plain]),
    ),
];

/** Records every statement; answers "the chain is empty". */
function recordingClient() {
    const stored: unknown[] = [];
    return {
        stored,
        client: {
            $executeRawUnsafe: async (_sql: string, ...values: unknown[]) => {
                stored.push(...values);
                return 1;
            },
            $queryRawUnsafe: async <T,>() => [] as unknown as T,
        },
    };
}

describe('audit rows and encrypted fields', () => {
    it('ranges over both manifests', () => {
        console.log(`[audit-protected-fields] ${PAIRS.length} encrypted (model, field) pair(s) from two manifests`);
        expect(PAIRS.length).toBeGreaterThan(50);
        expect(PAIRS).toContainEqual(['ParcelLease', 'lessorName']);
        expect(PAIRS).toContainEqual(['User', 'email']);
    });

    it.each(PAIRS)('%s.%s: the diff snapshot keeps the key and drops the value', (model, field) => {
        const out = redactSensitiveFields({ [field]: MARKER, status: 'OPEN' }, 0, model);
        expect(out).toEqual({ [field]: '[REDACTED]', status: 'OPEN' });
    });

    it.each(PAIRS)('%s.%s: neither writer stores it, at any depth', async (model, field) => {
        const direct = recordingClient();
        await appendAuditEntry(
            {
                tenantId: 't1',
                userId: null,
                entity: model,
                entityId: 'e1',
                action: 'UPDATE',
                detailsJson: { category: 'custom', after: { [field]: MARKER }, changedFields: [field] },
                metadataJson: { patch: [{ [field]: MARKER }] },
                diffJson: { before: { [field]: { set: MARKER } } },
            },
            direct.client,
            { onCallerTransaction: true },
        );
        const viaLogEvent = recordingClient();
        await logEvent(viaLogEvent.client as never, makeRequestContext('ADMIN'), {
            action: 'UPDATED',
            entityType: model,
            entityId: 'e1',
            details: 'Updated',
            metadata: { [field]: MARKER, nested: { [field]: MARKER } },
        });
        for (const { stored } of [direct, viaLogEvent]) {
            const row = JSON.stringify(stored);
            // The control: the row WAS written and still names the field.
            expect(row).toContain(field);
            expect(row).toContain('e1');
            expect(row).not.toContain(MARKER);
        }
    });

    it('keeps what is not a disclosure', () => {
        const input = {
            description: null,
            resolution: '',
            hasResolution: true,
            changedFields: ['description'],
            status: 'DONE',
        };
        expect(redactProtectedValues('Task', input)).toEqual(input);
        expect(redactSensitiveFields({ description: null }, 0, 'Task')).toEqual({ description: null });
        // `description` on a model that stores it in plaintext is untouched.
        const plain = { description: 'spring service' };
        expect(redactProtectedValues('AssetMaintenance', plain)).toBe(plain);
        expect(protectedFieldsOf('AssetMaintenance').size).toBe(0);
    });

    it('a nested relation is redacted by every protected name', () => {
        // Depth > 0 no longer says which model the object is.
        expect(
            redactSensitiveFields({ assignee: { id: 'u1', email: MARKER, name: MARKER } }, 0, 'Asset'),
        ).toEqual({ assignee: { id: 'u1', email: '[REDACTED]', name: '[REDACTED]' } });
    });

    it('a member\'s certificates are redacted on the membership and inside a spray snapshot', () => {
        expect(
            redactSensitiveFields(
                { role: 'EDITOR', applicatorCertNo: MARKER, agronomistCertNo: MARKER, agronomistName: MARKER },
                0,
                'TenantMembership',
            ),
        ).toEqual({
            role: 'EDITOR',
            applicatorCertNo: '[REDACTED]',
            agronomistCertNo: '[REDACTED]',
            agronomistName: '[REDACTED]',
        });
        // A cleared certificate stays readable as cleared.
        expect(redactSensitiveFields({ applicatorCertNo: null }, 0, 'TenantMembership')).toEqual({
            applicatorCertNo: null,
        });
        expect(
            redactSensitiveFields(
                { conditionsJson: { windSpeed: 3, operatorCertNo: MARKER, agronomistName: MARKER } },
                0,
                'LogEntry',
            ),
        ).toEqual({ conditionsJson: { windSpeed: 3, operatorCertNo: '[REDACTED]', agronomistName: '[REDACTED]' } });
    });
});
