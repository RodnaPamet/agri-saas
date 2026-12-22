/**
 * Is this base URL the operator's OWN machine or network?
 *
 * A person agrees to ONE named provider (`AI_PROVIDER_NAME` in
 * `@/lib/legal/ai-consent`), so a prompt may go to that provider or stay on
 * hardware the operator runs, and nowhere else. The `ollama` route target is
 * the second case, and it takes its address from `AI_BASE_URL`, a free-text
 * setting: pointed at a hosted endpoint it would leave the box, and leave it
 * unredacted, because redaction is skipped for a local target.
 *
 * An unrecognised public name answers `false`. Somebody running their own
 * model behind a public DNS name has to reach it by a private one, which is
 * the cheaper mistake of the two.
 */
import { isPrivateAddress } from '@/lib/security/webhook-safety';

const PRIVATE_NAME_SUFFIXES = ['.local', '.internal', '.lan', '.localhost', '.home.arpa'];

export function isOwnHostUrl(baseURL: string | undefined): boolean {
    if (!baseURL) return false;
    let host: string;
    try {
        host = new URL(baseURL).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    } catch {
        return false;
    }
    if (!host) return false;
    if (isPrivateAddress(host)) return true;
    // A single label (`localhost`, a compose service name) resolves only on
    // this machine or network. A colon means a public IPv6 literal, not a name.
    if (!host.includes('.') && !host.includes(':')) return true;
    return PRIVATE_NAME_SUFFIXES.some((s) => host.endsWith(s));
}
