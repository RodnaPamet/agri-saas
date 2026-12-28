/**
 * MECHANISATOR operator lockdown — `isOperatorAllowedPath`.
 *
 * The pure allowlist the middleware wires to a redirect (pages) / 403 (APIs).
 * A machine-operator persona may reach ONLY their "My work" screen + the
 * field-operation completion flow, and only the task/field-op data APIs.
 */
import { isOperatorAllowedPath, isOperatorSecondFactorPath } from '@/lib/auth/guard';

const slug = 'acme';

describe('isOperatorAllowedPath — the assistant (agrent-ios#915)', () => {
    it.each(['stream', 'transcribe', 'speak'])('admits %s exactly, whose route asks its own flag', (route) => {
        expect(isOperatorAllowedPath(`/api/t/acme/assistant/${route}`, slug)).toBe(true);
        expect(isOperatorAllowedPath(`/api/t/acme/assistant/${route}/more`, slug)).toBe(false);
        expect(isOperatorAllowedPath(`/api/t/acme/assistant/${route}er`, slug)).toBe(false);
    });
    it.each(['', '/file-kind', '/new-route', '/conversations'])('and nothing else under it: «%s»', (path) => {
        expect(isOperatorAllowedPath(`/api/t/acme/assistant${path}`, slug)).toBe(false);
    });
});

describe('isOperatorAllowedPath — allowed surfaces', () => {
    it('allows the My work screen, field-operation completion, and the fields/locations pages', () => {
        expect(isOperatorAllowedPath('/t/acme/my-work', slug)).toBe(true);
        expect(isOperatorAllowedPath('/t/acme/field/task-1', slug)).toBe(true);
        expect(isOperatorAllowedPath('/t/acme/field/task-1/anything', slug)).toBe(true);
        expect(isOperatorAllowedPath('/t/acme/locations', slug)).toBe(true);
        expect(isOperatorAllowedPath('/t/acme/locations/loc-1', slug)).toBe(true);
        // #812 — the offline-diagnostics instrument. The operator's phone is
        // the one it measures, so locking the operator out put the instrument
        // out of reach of its own subject.
        expect(isOperatorAllowedPath('/t/acme/diagnostics/offline', slug)).toBe(true);
        expect(isOperatorAllowedPath('/t/acme/diagnostics/offline/', slug)).toBe(true);
    });

    it('allows the queue, field-op, task-status, locations, and agro-tile APIs', () => {
        expect(isOperatorAllowedPath('/api/t/acme/farm-tasks', slug)).toBe(true);
        expect(isOperatorAllowedPath('/api/t/acme/farm-tasks?open=1', slug)).toBe(true);
        expect(isOperatorAllowedPath('/api/t/acme/field-operations/t1', slug)).toBe(true);
        expect(isOperatorAllowedPath('/api/t/acme/field-operations/t1/parcels/l1', slug)).toBe(true);
        expect(isOperatorAllowedPath('/api/t/acme/tasks/t1/status', slug)).toBe(true);
        // The fields map: list, detail, parcels, basemap tiles, index overlays.
        expect(isOperatorAllowedPath('/api/t/acme/locations', slug)).toBe(true);
        expect(isOperatorAllowedPath('/api/t/acme/locations/loc-1/parcels', slug)).toBe(true);
        expect(isOperatorAllowedPath('/api/t/acme/locations/loc-1/basemap/1/2/3', slug)).toBe(true);
        expect(isOperatorAllowedPath('/api/t/acme/agro/ndvi-tiles', slug)).toBe(true);
        // The farm's map markers, read-only (agrent-ios #833): the path is
        // open, and the writes are refused by `assertCanWrite` — held in
        // tests/integration/farm-markers.test.ts.
        expect(isOperatorAllowedPath('/api/t/acme/map-markers', slug)).toBe(true);
        expect(isOperatorAllowedPath('/api/t/acme/map-markers/mk-1/photo', slug)).toBe(true);
        // A prefix match must not open a sibling that merely starts the same.
        expect(isOperatorAllowedPath('/api/t/acme/map-markersx', slug)).toBe(false);
    });

    it('allows the second factor by method, and nothing else under security', () => {
        for (const [method, p] of [
            ['GET', '/t/acme/auth/mfa'],
            ['GET', '/t/acme/security/mfa'],
            ['GET', '/api/t/acme/security/mfa/enroll'],
            ['HEAD', '/api/t/acme/security/mfa/enroll'],
            ['HEAD', '/t/acme/auth/mfa'],
            ['POST', '/api/t/acme/security/mfa/enroll/start'],
            ['POST', '/api/t/acme/security/mfa/enroll/verify'],
            ['POST', '/api/t/acme/security/mfa/challenge/verify'],
        ]) {
            expect([method, p, isOperatorSecondFactorPath(p, slug, method)]).toEqual([method, p, true]);
            // The method-blind gate stays closed; only the method-aware one opens.
            expect([p, isOperatorAllowedPath(p, slug)]).toEqual([p, false]);
        }
        for (const [method, p] of [
            ['DELETE', '/api/t/acme/security/mfa/enroll'],
            ['HEAD', '/api/t/acme/security/mfa/enroll/start'],
            ['POST', '/api/t/acme/security/mfa/enroll'],
            ['GET', '/t/acme/auth/mfa/other'],
            ['GET', '/t/acme/security'],
            ['GET', '/t/acme/security/mfa-policy'],
            ['GET', '/t/other/auth/mfa'],
            ['GET', '/api/t/acme/security/mfa'],
            ['PUT', '/api/t/acme/security/mfa/policy'],
            ['GET', '/api/t/acme/security/mfa/enrollments'],
            ['GET', '/api/t/acme/security/sessions'],
        ]) {
            expect([method, p, isOperatorSecondFactorPath(p, slug, method)]).toEqual([method, p, false]);
        }
    });
});

describe('isOperatorAllowedPath — blocked surfaces', () => {
    it('blocks every other tenant page (redirected to My work)', () => {
        for (const p of [
            '/t/acme/dashboard',
            '/t/acme/risks',
            '/t/acme/journal',
            '/t/acme/farm-tasks',
            '/t/acme/admin/members',
            '/t/acme/exchange',
        ]) {
            expect(isOperatorAllowedPath(p, slug)).toBe(false);
        }
    });

    it('blocks every other tenant API (403)', () => {
        for (const p of [
            '/api/t/acme/risks',
            '/api/t/acme/practices',
            '/api/t/acme/evidence',
            '/api/t/acme/admin/members',
            '/api/t/acme/dashboard/ag',
        ]) {
            expect(isOperatorAllowedPath(p, slug)).toBe(false);
        }
    });

    it('is not fooled by prefix spoofing', () => {
        // A path that merely STARTS with an allowed segment must not slip
        // through — the boundary is a `/`, end, or `?`.
        expect(isOperatorAllowedPath('/api/t/acme/farm-tasks-evil', slug)).toBe(false);
        expect(isOperatorAllowedPath('/api/t/acme/tasksomething', slug)).toBe(false);
        expect(isOperatorAllowedPath('/api/t/acme/locations-secret', slug)).toBe(false);
        expect(isOperatorAllowedPath('/t/acme/my-workshop', slug)).toBe(false);
        expect(isOperatorAllowedPath('/t/acme/fieldwork', slug)).toBe(false);
        expect(isOperatorAllowedPath('/t/acme/locationsX', slug)).toBe(false);
        // #812 is an EXACT match, not a `/diagnostics/` prefix. These three
        // separate the two implementations: a `startsWith` would let all of
        // them through, and `diagnostics` is a namespace whose future siblings
        // inherit nothing from that decision.
        expect(isOperatorAllowedPath('/t/acme/diagnostics', slug)).toBe(false);
        expect(isOperatorAllowedPath('/t/acme/diagnostics/offline/secrets', slug)).toBe(false);
        expect(isOperatorAllowedPath('/t/acme/diagnostics/tenant-data', slug)).toBe(false);
    });
});

describe('isOperatorAllowedPath — landowner data under /locations (#3213)', () => {
    const slug = 'acme';
    it('blocks a parcel’s leases, though they sit under the allowed /locations prefix', () => {
        expect(isOperatorAllowedPath('/api/t/acme/locations/loc-1/parcels/p1/leases', slug)).toBe(false);
        expect(isOperatorAllowedPath('/api/t/acme/locations/loc-1/parcels/p1/leases/lease-9', slug)).toBe(false);
        expect(isOperatorAllowedPath('/api/t/acme/locations/loc-1/parcels/p1/leases?x=1', slug)).toBe(false);
    });

    it('control: the rest of a parcel stays reachable', () => {
        expect(isOperatorAllowedPath('/api/t/acme/locations/loc-1/parcels/p1', slug)).toBe(true);
        expect(isOperatorAllowedPath('/api/t/acme/locations/loc-1/parcels/p1/leasesummary-not-a-lease-route', slug)).toBe(true);
    });
});

describe('isOperatorAllowedPath — back-office subtrees under /locations (#3214)', () => {
    const slug = 'acme';
    it.each([
        '/api/t/acme/locations/loc-1/cadastre-import',
        '/api/t/acme/locations/loc-1/cadastre-import/job-1',
        '/api/t/acme/locations/loc-1/spatial-import',
        '/api/t/acme/locations/loc-1/spatial-import/job-1',
        '/api/t/acme/locations/loc-1/farm-record',
        '/api/t/acme/locations/loc-1/farm-record/drive',
        '/api/t/acme/locations/loc-1/farm-records',
        '/api/t/acme/locations/loc-1/farm-records?limit=5',
        '/api/t/acme/locations/bulk/delete',
    ])('blocks %s', (path) => {
        expect(isOperatorAllowedPath(path, slug)).toBe(false);
    });

    it.each([
        '/api/t/acme/locations',
        '/api/t/acme/locations/loc-1',
        '/api/t/acme/locations/loc-1/parcels',
        '/api/t/acme/locations/loc-1/parcel-clusters',
        '/api/t/acme/locations/loc-1/basemap/12/2290/1500',
        '/api/t/acme/locations/loc-1/tiles/12/2290/1500',
        '/api/t/acme/locations/loc-1/operations',
        '/api/t/acme/locations/loc-1/smart-defaults',
        // A location whose id merely starts with a blocked word is still a location.
        '/api/t/acme/locations/bulky-field',
    ])('control: keeps the field-map read %s', (path) => {
        expect(isOperatorAllowedPath(path, slug)).toBe(true);
    });
});

describe('isOperatorAllowedPath — the cadastre routes, the lookup by identifier included (#3307)', () => {
    // Nothing allows `/cadastre`, so every route under it is refused by the
    // same rule — the lookup inherits the siblings' refusal rather than
    // carrying one of its own. Pinned so a future allowance for one cadastre
    // route has to decide about the others in the same diff.
    const slug = 'acme';
    it.each([
        '/api/t/acme/cadastre/config',
        '/api/t/acme/cadastre/parcels',
        '/api/t/acme/cadastre/parcels?bbox=23.30,42.60,23.31,42.61',
        '/api/t/acme/cadastre/parcels/config',
        '/api/t/acme/cadastre/parcels/lookup',
        '/api/t/acme/cadastre/parcels/lookup?ids=68134.8360.729',
        '/api/t/acme/cadastre/wms/12/2290/1500',
    ])('blocks %s', (path) => {
        expect(isOperatorAllowedPath(path, slug)).toBe(false);
    });
});
