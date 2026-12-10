/**
 * `POST /api/auth/passkey/options` — a sign-in challenge for a passkey
 * (#3478). Shared by the web login page and the phone. Names no account:
 * the passkey is discoverable, so the device offers what it holds for this
 * host. Anonymous by necessity — nobody is signed in yet — and so on the
 * login budget, because every call writes a challenge row.
 */
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';
import { startPasskeySignIn } from '@/app-layer/usecases/passkeys';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async () => {
        const body = await startPasskeySignIn();
        return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'passkey-options' } },
);
