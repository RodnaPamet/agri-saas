/**
 * No route reports its own identity from a variable that matches the sibling
 * product — #3354.
 *
 * ## What happened
 *
 * `/api/admin/diagnostics` composed `service.name` as
 * `process.env.OTEL_SERVICE_NAME || 'inflect-compliance'`. That variable is
 * measured ABSENT on the production VM and set nowhere in `deploy/`, so the
 * one endpoint whose whole job is answering "what am I talking to" answered
 * with the SIBLING PRODUCT's name.
 *
 * `src/lib/service-identity.ts` names that exact variable as the thing not to
 * derive identity from, and says why: it defaults to the same string
 * `package.json` still carries, so it matches the sibling EXACTLY — "worse
 * than no identity at all". The #1117/#1143 class is what that is about:
 * `app.agrent.bg` was served intermittently by a different application for
 * nearly six hours, and the GCP uptime check survived only because the
 * misrouting app happened not to emit the string being matched.
 *
 * ## The property, and why it is a source guard
 *
 * Four routes emit an identity field today — three probes and the diagnostics
 * endpoint. The property is that NONE of them derives it from the environment
 * or the package name; all four use the `SERVICE_ID` literal. That is a
 * statement about source text, which is what a guard is for, and an executing
 * test could not cover it anyway: a test process has whatever environment the
 * runner gives it, so `OTEL_SERVICE_NAME` being unset locally would make a
 * broken route LOOK correct.
 *
 * The population is DERIVED from the filesystem — every route file emitting a
 * `service` field — so a fifth endpoint is covered the moment it exists rather
 * than when somebody remembers to list it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT, routeFiles } from '../../scripts/lib/api-routes';
import { blankNonCode } from '../helpers/blank-non-code';

/** The env reads that resolve to the sibling product's name. */
const FORBIDDEN_SOURCES = ['OTEL_SERVICE_NAME', 'npm_package_name'] as const;

/** Route files that emit an identity field at all — the derived population. */
function identityRoutes(): string[] {
    return routeFiles().filter((rel) => {
        const code = blankNonCode(readFileSync(join(ROOT, rel), 'utf8'));
        return /\bservice:\s*(SERVICE_ID|\{)/.test(code);
    });
}

const IDENTITY_ROUTES = identityRoutes();

describe('service identity is a literal, never derived (#3354)', () => {
    it('[service-identity] ranges over the routes that report an identity', () => {
        console.log(
            `[service-identity] ${IDENTITY_ROUTES.length} route(s) emit a service field: `
                + IDENTITY_ROUTES.join(', '),
        );
        // Four today. A floor, because a changed emit shape would make this
        // range over nothing and pass — the failure this repo keeps finding
        // in its own guards.
        expect(IDENTITY_ROUTES.length).toBeGreaterThanOrEqual(4);
    });

    it('not one of them reads its identity from the environment', () => {
        const offenders: string[] = [];
        for (const rel of IDENTITY_ROUTES) {
            const code = blankNonCode(readFileSync(join(ROOT, rel), 'utf8'));
            for (const v of FORBIDDEN_SOURCES) {
                if (code.includes(v)) offenders.push(`${rel} reads ${v}`);
            }
        }
        if (offenders.length > 0) {
            throw new Error(
                `${offenders.length} identity report(s) derive the service name:\n\n`
                    + offenders.map((o) => `  ${o}`).join('\n')
                    + '\n\n`OTEL_SERVICE_NAME` and the package name both default to the '
                    + "SIBLING product's string, so a probe requiring the result goes green "
                    + 'on exactly the misroute it exists to detect (#1117/#1143). Import '
                    + '`SERVICE_ID` from `@/lib/service-identity` instead — it is a literal '
                    + 'for this reason.',
            );
        }
        expect(offenders).toEqual([]);
    });

    it('each of them imports SERVICE_ID — the positive control', () => {
        // Without this, deleting the identity field entirely would satisfy the
        // negated assertion above. The population filter keys on EMITTING a
        // service field, so a route that stopped emitting one would simply
        // leave the population and take its silence with it.
        const missing = IDENTITY_ROUTES.filter((rel) => {
            const code = blankNonCode(readFileSync(join(ROOT, rel), 'utf8'));
            return !code.includes('SERVICE_ID');
        }).sort();
        expect({ emitsIdentityWithoutTheLiteral: missing })
            .toEqual({ emitsIdentityWithoutTheLiteral: [] });
    });

    it('the detector would FIRE on the defect — proved on synthetic source', () => {
        // The shape #3354 actually had, so the assertions above are graded on
        // behaviour rather than on today's tree being clean.
        const broken = "const x = { service: { name: process.env.OTEL_SERVICE_NAME || 'x' } };";
        expect(/\bservice:\s*(SERVICE_ID|\{)/.test(blankNonCode(broken))).toBe(true);
        expect(blankNonCode(broken).includes('OTEL_SERVICE_NAME')).toBe(true);
        // And prose naming the variable must NOT trip it — this file's own
        // subject appears in four docblocks across the routes it polices.
        const prose = '// never read OTEL_SERVICE_NAME here\nconst y = { service: SERVICE_ID };';
        expect(blankNonCode(prose).includes('OTEL_SERVICE_NAME')).toBe(false);
    });
});
