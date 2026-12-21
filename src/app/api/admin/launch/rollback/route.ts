/**
 * Close the launch by hand (P11.8, #1202). The same restore the guard job
 * performs, for an operator who has seen something the SLOs cannot.
 *
 * It is also the REHEARSAL's forced trip: open `mode: "rehearsal"`, then POST
 * here, and the snapshot, the chain entry and the email all run against the
 * throwaway `launch.rehearsal` key. See `docs/runbooks/launch-rollback.md`.
 *
 * Answers 200 with `rolledBack: false` when nothing is open, rather than an
 * error, so a retried request after a lost response is harmless.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { moderatorRefFor } from '@/lib/auth/platform-admin';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';
import { RollbackLaunchBody } from '@/app-layer/schemas/launch.schemas';
import { rollbackLaunch } from '@/app-layer/usecases/launch';
import { notifyLaunchRollback } from '@/app-layer/usecases/launch-notify';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        let raw: unknown;
        try {
            raw = await req.json();
        } catch {
            return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
        }
        const body = RollbackLaunchBody.parse(raw);

        const result = await rollbackLaunch({ reason: body.reason, actor: moderatorRefFor(gate.actor) });
        // The mail is AFTER the restore and cannot fail it: notifyLaunchRollback
        // never throws, and the chain entry is already written.
        const notified = result.rolledBack
            ? (await notifyLaunchRollback({ kind: 'manual', reason: body.reason, mode: result.mode })).sent
            : 0;
        return jsonResponse({ result, notified });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'platform-launch-console' } },
);
