import { notFound, redirect } from 'next/navigation';

import { auth } from '@/auth';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { TERMS_VERSION } from '@/lib/legal/terms';
import { redirectIfSuspended } from '@/lib/auth/suspension-page';
import { wizardNext, wizardPath } from '@/lib/auth/registration-path';
import { passwordAccountsClosed } from '@/lib/auth/password-accounts';
import { FarmWizard } from './FarmWizard';
import { holdPage } from './hold-pages';
import { openInvitation, placeAfterSignIn } from './after-sign-in';

/**
 * `/start` — the six-step front door (P3.8).
 *
 * ── it crosses an auth boundary half way through, and that is the design ──
 *
 * Steps 1–2 are registration and run UNAUTHENTICATED: `register/start` creates
 * an unverified user and `register/verify` proves the address. Steps 3–6 create
 * the farm through `POST /api/me/farms`, which is authenticated — the caller
 * has no farm yet, but it does need to be somebody.
 *
 * So the wizard signs in between step 2 and step 3, with the credentials the
 * person just supplied. That is not a shortcut around the login screen: the
 * email has been proven by a code at that point, which is strictly more than
 * a login establishes.
 *
 * Where passwords are closed (OD71) steps 1–2 are one: Google or Apple, which
 * returns to this page signed in. The terms and the 18+ declaration are then
 * taken at `/accept-terms`, as for every provider sign-in: there is no account
 * to record them against before it. The invitation and referral cookies and the
 * way back all outlive the trip, so the person returns here at step 3.
 *
 * An already-signed-in visitor skips straight to step 3. A person may hold
 * SEVERAL farms (owner ruling, relayed on P3.6), so "add another farm" is this
 * same flow minus the registration half — not a separate screen.
 *
 * Somebody who arrives by SIGNING IN (`signin=1`: from `/login`, or back from
 * Google or Apple) is not asked to add a farm when they already have one:
 * `placeAfterSignIn` sends them where they belong.
 *
 * ── the flag gate is here, not only on the API ──
 *
 * `POST /api/me/farms` calls `assertFeatureEnabled('social.farm-registration')`
 * and throws 404 when it is off. A flag that does not exist is off.
 *
 * Gating only the API would let somebody walk four steps and hit a 404 that
 * reads as a broken link. So the page refuses too, and refuses the same way —
 * `notFound()`, not a "coming soon" screen. The reasoning is the API's own:
 * a dark-launched surface should not be discoverable, and 403 or an explanatory
 * page both say "this exists and you cannot have it yet".
 *
 * Resolved with `userId: null` at step 1 because there is no user then. That
 * reads the global flag state, which is the right question: whether the
 * CAPABILITY is launched, not whether this person is in a cohort.
 */
export const dynamic = 'force-dynamic';

interface PageProps {
    searchParams: Promise<{ signin?: string | string[]; next?: string | string[] }>;
}

export default async function StartPage({ searchParams }: PageProps) {
    // The global flag state. A visitor at step 1 has no session, so a
    // cohort-scoped answer would be meaningless here.
    if (!(await isFeatureEnabled('social.farm-registration', null))) {
        notFound();
    }

    const session = await auth();
    const signedIn = Boolean(session?.user?.id);
    const query = await searchParams;
    const viaSignIn = query.signin === '1';
    const next = wizardNext(query.next);
    if (session?.user?.id) await redirectIfSuspended(session.user.id);
    // A signed-in account settles what it owes first, then comes back to add
    // its farm. The Edge holds only farm and person paths and this page is
    // neither, so without this somebody who has just registered with Google
    // fills in the whole wizard and is refused at the end. Same order as the
    // Edge: the key (#3463), the terms with the 18+ declaration, the
    // declaration alone.
    const here = viaSignIn ? wizardPath(next) : '/start';
    if (session?.user?.accessPending === true) {
        // An invited person needs no key: accepting the invitation settles it.
        // Somebody Apple returned with a hidden address has not accepted yet,
        // and the key page would ask for something nobody gave them.
        const invitation = viaSignIn ? await openInvitation(session.user, next) : null;
        redirect(invitation ?? holdPage('ACCESS_KEY_REQUIRED', here));
    }
    if (session?.user?.termsPending === true) redirect(holdPage('TERMS_ACCEPTANCE_REQUIRED', here));
    if (session?.user?.agePending === true) redirect(holdPage('AGE_CONFIRMATION_REQUIRED', here));
    if (viaSignIn && session?.user?.id) {
        const place = await placeAfterSignIn(session.user, next);
        if (place) redirect(place);
    }

    // #2782 — the «Публикувайте стопанството си» step. Resolved for the
    // signed-in person when there is one, else globally: a cohort-gated row
    // answers off for a null user, which hides the step — the safe direction.
    const userId = session?.user?.id ?? null;
    const [publicProfileEnabled, usageEventsEnabled] = await Promise.all([
        isFeatureEnabled('social.public-profile', userId),
        isFeatureEnabled('usage.events', userId),
    ]);

    return (
        <FarmWizard
            publicProfileEnabled={publicProfileEnabled}
            usageEventsEnabled={usageEventsEnabled}
            // A signed-in visitor is adding a farm, not registering: the first
            // two steps have nothing left to ask them.
            startAtFarmType={signedIn}
            // OD71: with passwords closed, step 1 is Google or Apple, which
            // comes back to this page signed in.
            providersOnly={passwordAccountsClosed()}
            // Signing in from the wizard comes back here, so that the check
            // above runs for the account that signed in.
            returnTo={wizardPath(next)}
            reloadAfterCode={viaSignIn}
            // Passed down rather than imported in the client component, so
            // what the browser sends back as "the version I displayed" is the
            // version this render actually served. `register/start` refuses
            // any other value (P3.1).
            termsVersion={TERMS_VERSION}
        />
    );
}
