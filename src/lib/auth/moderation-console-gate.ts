/**
 * The moderation console's SESSION door admits a PERSON on the platform
 * tenant, and nothing else.
 *
 * `assertPlatformSupport` restricts the door to the platform tenant, and that
 * is not enough on its own: a farm API key (`iflk_`) on that tenant with `*`
 * or admin read+write resolves to an `admin.manage` context too. The routes
 * would then attribute the decision — or the opening of a private message — to
 * `user:<the key's creator>`, a person who pressed nothing and may since have
 * been suspended or removed. So a key is refused here, before any read.
 *
 * Machine access to moderation is the KEYED door (`/api/admin/moderation/*`,
 * `x-platform-admin-key`), which records a key generation rather than
 * pretending to be somebody. No farm API key exists in production today, so
 * the refusal breaks nothing.
 */
import type { RequestContext } from '@/app-layer/types';
import { assertPlatformSupport } from '@/lib/auth/platform-support';
import { codedForbidden } from '@/lib/errors/types';

export function assertModerationConsolePerson(ctx: RequestContext): void {
    // Platform tenant first, so another farm's caller still gets the 404 that
    // does not confirm the console exists.
    assertPlatformSupport(ctx);
    if (ctx.apiKeyId) {
        throw codedForbidden(
            'API_KEY_FAMILY_NOT_ENABLED',
            'API keys cannot be used for "moderation". That surface has not been enabled for key access.',
            { resource: 'moderation' },
        );
    }
}
