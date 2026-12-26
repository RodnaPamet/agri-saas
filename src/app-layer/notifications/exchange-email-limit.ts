/**
 * How many exchange emails one person's actions may cause in a day.
 *
 * An inquiry and a message each mail the owners and admins of the OTHER farm.
 * The request limits bound how fast one person writes; this bounds how much
 * mail that produces, across every farm, listing and thread. Past it the
 * inquiry or message still goes through with its in-app notification, and
 * only the email is left out.
 *
 * Counted per EMAIL rather than per message, because one message to a farm
 * with four admins is four emails; and per PERSON rather than per farm, so
 * belonging to several farms gives nobody several budgets.
 */
import { checkRateLimitDistributed } from '@/lib/rate-limit/mutationRateLimit';
import { checkRateLimit, EXCHANGE_EMAIL_PER_SENDER_LIMIT, type RateLimitResult } from '@/lib/security/rate-limit';
import { logger } from '@/lib/observability/logger';

/**
 * Take one email from the sender's budget. False means: do not mail this one.
 *
 * Never throws, because the message is already committed. The shared counter
 * checks and records in one atomic step, so concurrent sends cannot both take
 * the last unit, and it already falls back to an in-process count when Redis
 * does not answer. The catch keeps that true for a failure it did not expect:
 * the answer is still a count, never "allowed because we could not tell".
 *
 * Not subject to `RATE_LIMIT_ENABLED=0`. That switch stops requests being
 * refused, and nothing is refused here.
 */
export async function takeExchangeEmail(senderUserId: string): Promise<boolean> {
    const key = `exchange-email:user:${senderUserId}`;
    let result: RateLimitResult;
    try {
        result = await checkRateLimitDistributed(key, EXCHANGE_EMAIL_PER_SENDER_LIMIT);
    } catch {
        result = checkRateLimit(key, EXCHANGE_EMAIL_PER_SENDER_LIMIT);
    }
    if (!result.allowed) {
        logger.info('exchange.email_withheld_sender_limit', { component: 'exchange' });
    }
    return result.allowed;
}
