/**
 * The invite row's status badge decides between three EXCLUSIVE states, and
 * the priority between them is the deliverable — #3464.
 *
 * ## Why a unit test and not a rendered one
 *
 * `/admin/members` is a client component behind three fetches, and a DOM
 * assertion reaches one branch per mount. The decision is a pure function, so
 * it is exported and asserted directly — the same trade P8.3 made for
 * `buildTimelineRows` ("so the grouping and divider rules, the actual
 * deliverable, are asserted on the row shape rather than inferred from the
 * DOM").
 *
 * ## What would break without each assertion
 *
 * The order matters because two of the three states can be true at once: an
 * invite whose email BOUNCED and which somebody then opened with the wrong
 * account carries both `inviteDelivery` and `refusedAt`. REFUSED has to win —
 * it is terminal and tells the admin to send a new invite, while a bounce
 * invites them to wait.
 *
 * And an UNRECOGNISED delivery token must not fall through to «Чака приемане».
 * That is the rule `inviteDelivery`'s own docblock states and the bug the
 * field exists to fix: "an unrecognised event rendering as *still pending* is
 * the exact bug this field exists to fix."
 */
import {
    inviteStatusBadge,
    type Invite,
} from '@/app/t/[tenantSlug]/(app)/admin/members/invite-status';

const base: Invite = {
    id: 'inv-1',
    email: 'ivan@example.bg',
    role: 'READER',
    expiresAt: '2026-12-31T00:00:00.000Z',
    createdAt: '2026-12-01T00:00:00.000Z',
    invitedBy: null,
};

describe('inviteStatusBadge — the invite row’s single status (#3464)', () => {
    it('a pending invite is neutral', () => {
        expect(inviteStatusBadge({ ...base, status: 'PENDING' })).toEqual({
            variant: 'neutral',
            key: 'invitePending',
        });
    });

    it('an invite with no status at all is pending, not blank', () => {
        // An older client, or a row from before the field shipped. Reading
        // absence as "something is wrong" would put an error badge on every
        // healthy invite served by a deployment mid-rollout.
        expect(inviteStatusBadge(base).key).toBe('invitePending');
    });

    it('a refusal names its reason', () => {
        expect(
            inviteStatusBadge({
                ...base,
                status: 'REFUSED',
                refusedReason: 'EMAIL_MISMATCH',
            }),
        ).toEqual({ variant: 'error', key: 'inviteRefusedEmailMismatch' });
    });

    it('a refusal with a reason this client does not know still reads as refused', () => {
        // Deployment skew: the server is ahead. The row is still terminal, so
        // the generic label is right and a missing-key render is not.
        expect(
            inviteStatusBadge({
                ...base,
                status: 'REFUSED',
                refusedReason: 'SOMETHING_NEWER',
            }),
        ).toEqual({ variant: 'error', key: 'inviteRefused' });
    });

    it('REFUSED WINS over a delivery failure — the priority that matters', () => {
        // Both can be true: the email bounced AND somebody opened the link
        // with the wrong account. The remedies differ — "send a new invite"
        // against "wait, or check the address" — and only one of them is
        // terminal.
        expect(
            inviteStatusBadge({
                ...base,
                status: 'REFUSED',
                refusedReason: 'EMAIL_MISMATCH',
                inviteDelivery: 'BOUNCED',
            }),
        ).toEqual({ variant: 'error', key: 'inviteRefusedEmailMismatch' });
    });

    it.each([
        ['BOUNCED', 'inviteBounced'],
        ['COMPLAINED', 'inviteComplained'],
    ])('a %s delivery is a warning, labelled %s', (token, key) => {
        expect(inviteStatusBadge({ ...base, inviteDelivery: token })).toEqual({
            variant: 'warning',
            key,
        });
    });

    it('an UNRECOGNISED delivery token is a problem, never "pending"', () => {
        // The rule `inviteDelivery`'s docblock states, and the whole reason
        // that field is an enum-shaped string rather than a boolean.
        expect(inviteStatusBadge({ ...base, inviteDelivery: 'SOME_FUTURE_EVENT' })).toEqual({
            variant: 'warning',
            key: 'inviteDeliveryUnknown',
        });
    });

    it('CONTROL: every key this function can return exists in BOTH catalogues', () => {
        // Without this the assertions above are statements about string
        // literals. `invite-refusal-reasons-are-mapped` covers the REASON
        // tokens the server writes; this covers the keys the CLIENT can ask
        // for, which is the other half — including the three delivery labels
        // that no server-side reason list mentions.
        const en = require('../../messages/en/app.json').admin.members;
        const bg = require('../../messages/bg/app.json').admin.members;
        const keys = [
            inviteStatusBadge(base).key,
            inviteStatusBadge({ ...base, status: 'REFUSED', refusedReason: 'EMAIL_MISMATCH' }).key,
            inviteStatusBadge({ ...base, status: 'REFUSED', refusedReason: 'X' }).key,
            inviteStatusBadge({ ...base, inviteDelivery: 'BOUNCED' }).key,
            inviteStatusBadge({ ...base, inviteDelivery: 'COMPLAINED' }).key,
            inviteStatusBadge({ ...base, inviteDelivery: 'WAT' }).key,
        ];
        expect(new Set(keys).size).toBe(6);
        for (const k of keys) {
            expect({ key: k, en: Boolean(en[k]), bg: Boolean(bg[k]) })
                .toEqual({ key: k, en: true, bg: true });
        }
    });
});
