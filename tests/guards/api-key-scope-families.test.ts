/**
 * The API-key scope vocabulary keeps up with the API.
 *
 * `API_KEY_SCOPE_FAMILIES` is the list of path families a key's scopes may
 * name. A family absent from it cannot be reached by any key — including a `*`
 * key — which is the fail-closed default that makes adding a route safe.
 *
 * Fail-closed is only half a policy, though. Left alone, the list silently
 * falls behind the route tree, and a family added a year from now is refused
 * for reasons nobody remembers deciding. So this guard compares the list
 * against the filesystem and fails when they diverge, in EITHER direction:
 *
 *   - a new path family means someone must decide whether keys may reach it
 *     (adding it is a one-line, reviewed act — and NOT adding it is equally
 *     valid, which is why the refusal is a documented exclusion rather than an
 *     omission);
 *   - a family in the list that no longer exists is a scope customers can be
 *     issued that grants access to nothing.
 */
import * as path from 'node:path';

import { API_KEY_SCOPE_FAMILIES } from '@/lib/auth/api-key-scope';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

const TENANT_API_DIR = path.join(REPO_ROOT, 'src/app/api/t/[tenantSlug]');

/**
 * Families deliberately withheld from key access.
 *
 * Listing a family here refuses the surface to machine clients outright — a
 * second, blunter control than withholding the scope, since a scope must still
 * be GRANTED for a key to use one. Two entries so far, and neither is about
 * permissions: one is about whose CONSENT an act carries, the other about
 * whose IMAGERY is being redistributed.
 */
const DELIBERATELY_EXCLUDED: readonly string[] = [
    // A farm's map markers (#3661): pins with a note and a photo, drawn by
    // the web and the phone. No machine client has asked for them;
    // fail-closed until one does.
    'map-markers',
    // The task library (#3656): the new-task form's catalogue of standard
    // tasks, read by the web and the phone as they open that form. No
    // machine client has asked for it; fail-closed until one does.
    'task-templates',
    // The «Аренда» owners and heirs register (#3636). Excluded because every
    // row is a THIRD PARTY's name, address and phone — people who own land the
    // farm rents, not members of it — and no machine client has needed them.
    // Fail-closed until one does; `leases` stays scopable because a lease's
    // figures are the farm's own business data.
    'arenda',
    // Usage telemetry (#493). Excluded because the events are statements about
    // a PERSON using the app — `screen_opened` on a phone, a treatment saved by
    // somebody standing in a field. An `iflk_` key is not a person and carries
    // no `uiLanguage`, no device and no session, so a machine client recording
    // "a screen was opened" is incoherent in the same way the assistant case
    // below is.
    //
    // It would also be the one write path on the platform where a key could
    // manufacture data about human behaviour, which is precisely the data the
    // closed name vocabulary exists to keep trustworthy. Fail-closed is the
    // right default here and there is no use case to withhold.
    'usage-events',
    // «Асистент» (#2578). Excluded, and for a reason the other two do not
    // cover: this surface SPENDS. Every request is a model call charged against
    // the tenant's monthly AI budget, so a key that could reach it could drain
    // a farm's whole allowance without a person ever asking a question —
    // `ASSISTANT_ASK_LIMIT` bounds the rate, not the total, and the monthly cap
    // is the thing being consumed rather than a defence against this.
    //
    // There is also no machine use case to withhold. The assistant answers
    // about the SCREEN a person is on: its page context names a route, its
    // phase-2 path hands somebody a prefilled form to confirm, and #1677's
    // ruling resolves its sentences from the caller's `uiLanguage` — which an
    // `iflk_` context deliberately does not carry, because a key is not a
    // person. A machine client asking "what is on my screen" is incoherent.
    //
    // The refusal is already the behaviour (fail-closed); this records that it
    // is a decision. Revisit only with an answer for what a machine would ask
    // it and who pays for the answer.
    'assistant',
    // «Предположение на ИИ» (P10.8). Excluded for the assistant's reason: every
    // POST is a paid vision call against the farm's monthly AI budget, so a key
    // could drain it with no person asking. And the hint is written in the
    // caller's `uiLanguage`, which an `iflk_` context does not carry.
    'photo-hint',
    // «Документи» (#2495 Decision 4). The library holds the farm's own
    // contracts and, by design, lease agreements naming third parties —
    // `ParcelLease.lessorName` is in `ENCRYPTED_FIELDS` for exactly that
    // reason, and the persistent-SWR allowlist deliberately excludes
    // `/leases` on the same grounds.
    //
    // Excluded rather than scoped because the question an API key answers is
    // "may this machine client do routine work on my behalf", and a key that
    // could read this surface would let an integration pull every lease
    // contract a farm holds — with no person in the loop and no screen
    // showing it happened. The refusal is already the behaviour
    // (fail-closed); this records that it is a decision. Revisit only with
    // an answer for whose consent a machine read carries.
    'documents',
    // «Наклон на улица» (#3597). Excluded because the street search spends a
    // SHARED, EXTERNAL budget: OpenStreetMap's public Nominatim allows one
    // request a second for the whole deployment, and its usage policy forbids
    // bulk geocoding. A key would let an integration geocode a list of
    // addresses through us — a use the policy names, at a rate that would
    // leave every farmer's search answering GEOCODER_BUSY. A person searches
    // one street at a time on «Карта»; a machine has no such use to withhold.
    'terrain',
    // Machine tracking (#2948 stage 3). A position trace is EMPLOYEE LOCATION
    // DATA: `MachinePosition → Asset → TaskAsset → Task.assigneeUserId` names
    // the person who was at those coordinates, minute by minute, which is the
    // unstated premise under both owner rulings on this feature — the 30-day
    // raw retention and the drivers-informed columns.
    //
    // Excluded for `documents`' reason, one step further. That surface holds
    // contracts naming third parties; this one holds the movements of the
    // farm's own staff, and the owner's audience for it is OWNER + ADMIN —
    // narrow enough that even EDITOR is denied. A key that could read it would
    // let an integration pull every driver's whole day with no person in the
    // loop and no screen showing it happened, which is the opposite of the
    // confinement the two-role audience was chosen for.
    //
    // There is also no machine use case to withhold. The positions ARRIVE
    // through the listener and the vendor adapters, which authenticate as
    // themselves and do not use `iflk_` keys; these three routes exist so a
    // PERSON can look at a map. Nothing a machine client does needs them.
    //
    // The refusal is already the behaviour (fail-closed); this records that it
    // is a decision. Revisit only with an answer for whose consent a machine
    // read of an employee's movements carries — and note that answer is a
    // question for the owner, not for an integration's convenience.
    'machines',
    // P6.1 (#1810). `PUT /farm-brand/publication` is the only route here, and
    // it is the act of making a real farm's identity public — a page that can
    // be shared, printed onto A6 paper and into a QR code (P6.7), and later
    // indexed. It is gated on `assertCanAdmin` for that reason.
    //
    // Excluded rather than scoped because the question an API key answers is
    // "may this machine client do routine work on my behalf", and publishing
    // is not routine: it is a one-off decision with a consent record attached,
    // and the consent is the OWNER's. A key that could flip it would let an
    // integration publish a farm whose owner never saw the sheet.
    //
    // The current behaviour is already refusal (fail-closed), so this entry
    // changes nothing at runtime — it records that the refusal is a decision.
    // Revisit if an integration ever has a real reason to publish, which would
    // also need an answer for whose consent it is acting under.
    'farm-brand',
    // #2421 «Ортофотокарта». Three read-only routes that proxy МЗХ aerial
    // imagery, flight dates and the Ministry's physical blocks.
    //
    // Excluded rather than scoped for a licence reason, not a permission one.
    // МЗХ publishes no licence for this imagery — the WMS's `Fees: NONE` /
    // `AccessConstraints: NONE` are GeoServer defaults and the INSPIRE record
    // cites an Art. 13(1)(d) IP limitation — and the owner is asking them in
    // writing. A machine client holding a key could pull national imagery
    // through our proxy in bulk, at our address, which is precisely the use
    // that enquiry is about. A human panning a map is not.
    //
    // No client needs it either: the phone authenticates with a native JWE
    // bearer and the web with a cookie session, so nothing is lost. The
    // current behaviour is already refusal, so this entry changes nothing at
    // runtime — it records that the refusal is a decision.
    //
    // Revisit if МЗХ grants terms that cover redistribution to third-party
    // integrations, which is a different question from the one being asked.
    'ortho',
    // The farm's own logo (#3634): the picture in the phone's «Дом» button.
    // A person's surface — owner and admins set it from a photo, members see
    // it on their phone — with no machine use case, and an upload route a key
    // could fill with arbitrary images under the farm's name.
    'farm-logo',
];

/**
 * The families that actually carry routes.
 *
 * Derived from `collectSourceFiles` rather than a `readdirSync`, because a
 * hand-rolled collector can be gutted to return `[]` with every assertion
 * built on it still green — `file-collection-is-not-silently-empty` measured
 * that at 81 percent of the guards it could audit, and refuses new ones. The
 * helper's `floor` is the stronger guarantee: it REFUSES to return a short
 * list rather than reporting one.
 *
 * Deriving from route files rather than directories also asks the better
 * question. A directory with no route under it is not a reachable surface, so
 * it needs no scope.
 */
function familiesOnDisk(): string[] {
    const files = collectSourceFiles({
        roots: [TENANT_API_DIR],
        extensions: ['.ts'],
        exclude: (rel) => !rel.endsWith('route.ts'),
        floor: 200,
    });
    const families = new Set(
        files.map((f) => path.relative(TENANT_API_DIR, f).split(path.sep)[0]),
    );
    return [...families].sort();
}

describe('the scope vocabulary tracks the route tree', () => {
    const onDisk = familiesOnDisk();

    it('finds the route tree (positive control)', () => {
        // An empty read would make every assertion below vacuously true.
        expect(onDisk.length).toBeGreaterThan(30);
    });

    it('every path family is either scopable or deliberately excluded', () => {
        const unaccounted = onDisk.filter(
            (f) => !API_KEY_SCOPE_FAMILIES.includes(f) && !DELIBERATELY_EXCLUDED.includes(f),
        );
        if (unaccounted.length > 0) {
            throw new Error(
                `New tenant API path families are not accounted for in the API-key scope ` +
                    `vocabulary:\n\n  ${unaccounted.join('\n  ')}\n\n` +
                    `API keys are refused there (fail-closed, which is the safe default). ` +
                    `Decide deliberately: add each to API_KEY_SCOPE_FAMILIES in ` +
                    `src/lib/auth/api-key-scope.ts to allow scoped access, or to ` +
                    `DELIBERATELY_EXCLUDED in this file to record that machine clients ` +
                    `must not reach it.`,
            );
        }
        expect(unaccounted).toEqual([]);
    });

    it('no scopable family has been deleted from the API', () => {
        // A scope customers can be granted that reaches nothing is a support
        // cycle waiting to happen.
        const stale = API_KEY_SCOPE_FAMILIES.filter((f) => !onDisk.includes(f));
        expect(stale).toEqual([]);
    });

    it('the four pre-existing scope resources are still scopable', () => {
        // Backward compatibility, explicitly. Every key ever issued was scoped
        // with some of these; dropping one silently revokes live credentials.
        for (const legacy of ['evidence', 'tasks', 'reports', 'admin']) {
            expect(API_KEY_SCOPE_FAMILIES).toContain(legacy);
        }
    });
});
