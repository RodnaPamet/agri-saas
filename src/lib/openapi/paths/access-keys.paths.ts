/**
 * Access keys (#3463): spending one, and the superuser's console.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import {
    AccessKeyRowSchema,
    GenerateAccessKeysBody,
    RedeemAccessKeyBody,
} from '@/app-layer/schemas/access-keys.schemas';
import { op } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' } }),
});

const CONSOLE =
    '\n\nThe platform superuser only: `admin.manage` on the platform farm. Any other farm '
    + 'gets the platform-support refusal.';

export function registerAccessKeyPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'post',
        path: '/api/auth/access-key',
        operationId: 'redeemAccessKey',
        summary: 'Spend an access key for the signed-in account',
        description:
            'The way OUT of the access hold (owner, 2026-12-08). A NEW account that nobody has let in '
            + '— no key spent, no farm invitation accepted — carries `accessPending`, and every tenant '
            + 'and person route answers `403 ACCESS_KEY_REQUIRED` until this succeeds. Accounts that '
            + 'existed when keys started were let in by the migration.\n\n'
            + '`key` is taken as typed: case, spaces, dashes, a missing `AGR` prefix and Cyrillic '
            + 'look-alike letters are forgiven. Unknown, used and revoked keys are all '
            + '`400 ACCESS_KEY_INVALID`, so the answer tells a guesser nothing; the login rate limit '
            + 'applies.\n\nIdempotent for an account already let in (`granted: false`, nothing spent). '
            + 'Refresh the session afterwards: `accessPending` is a token claim.',
        tags: ['Auth'],
        body: RedeemAccessKeyBody,
        success: {
            status: 200,
            description: 'Let in. `granted` is false when the account already was.',
            schema: z.object({ ok: z.literal(true), granted: z.boolean() }).openapi('RedeemAccessKeyResponse'),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/access-keys',
        operationId: 'listAccessKeys',
        summary: 'Every access key, newest first',
        description: 'Each key with its note, and whether it is free, used (by whom and when) or revoked.' + CONSOLE,
        tags: ['Admin'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'The keys.',
            schema: z.object({ keys: z.array(AccessKeyRowSchema) }).openapi('AccessKeyList'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/access-keys',
        operationId: 'generateAccessKeys',
        summary: 'Make a batch of access keys',
        description:
            'Between 1 and 100 fresh keys sharing one optional note (who they are for). One person '
            + 'per key; no expiry.' + CONSOLE,
        tags: ['Admin'],
        params: TenantParams,
        body: GenerateAccessKeysBody,
        success: {
            status: 201,
            description: 'The keys made.',
            schema: z.object({ keys: z.array(AccessKeyRowSchema) }).openapi('GeneratedAccessKeys'),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/access-keys/{id}/revoke',
        operationId: 'revokeAccessKey',
        summary: 'Revoke an unused access key',
        description:
            '`404 ACCESS_KEY_NOT_FOUND` for no such key; `409 ACCESS_KEY_SPENT` for a used one — the '
            + 'account it let in stays in, so revoking it would change nothing. A revoked key again is '
            + 'a 200.' + CONSOLE,
        tags: ['Admin'],
        params: TenantParams.extend({
            id: z.string().openapi({ param: { name: 'id', in: 'path' } }),
        }),
        success: {
            status: 200,
            description: 'Revoked.',
            schema: z.object({ ok: z.literal(true) }).openapi('RevokeAccessKeyResponse'),
        },
    });
}
