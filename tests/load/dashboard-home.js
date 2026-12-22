// k6 load-test scenario — the «Начало» blocks on «Табло» (P10.4, #1201).
//
//   GET /api/t/{slug}/dashboard/home  — four blocks, ONE request
//
// The read-tier question (owner ruling 2026-12-22, P10.10) has two halves,
// and only one is measured here:
//
//   - COST PER OPEN: opening the dashboard charges the Edge read tier
//     (`API_READ_LIMIT`, 120/min per IP+user+tenant) ONCE for all four
//     blocks, because they are one read. That is a property of the design,
//     not of load; it is why the blocks are not four requests.
//   - LATENCY UNDER LOAD: the one read fans out to four bounded sub-reads
//     (one inbox page, four price references, the farm's open tasks + today's
//     journal, three channel threads). This script holds it to the same
//     p95 < 500ms list-read budget as `ag-parcel-list.js`, with p99 < 1500ms.
//
// The workflow runs with RATE_LIMIT_ENABLED=0, as every scenario here does:
// all VUs share one login, so a live read tier would 429 the run and measure
// the limiter instead of the read.
//
// A 200 is not enough: a block that failed reports `state: "unavailable"`
// inside a 200, so the check also requires that NO block reports it. Under
// load that is exactly the failure a status code would hide.
//
//   k6 run -e VUS=10 -e DURATION=2m tests/load/dashboard-home.js

import http from 'k6/http';
import { check, group, sleep } from 'k6';
import { Counter, Rate } from 'k6/metrics';
import { textSummary } from './vendor/k6-summary.js';
import { loadConfig } from './lib/config.js';
import { login } from './lib/auth.js';

const cfg = loadConfig();

const homeRequests = new Counter('home_requests');
const homeSuccessRate = new Rate('home_success_rate');
/** Proves the `check_group` tag binds — see tests/guards/k6-threshold-binding. */
const checkRuns = new Counter('check_runs');

const BLOCKS = ['awaitingAnswer', 'prices', 'farmToday', 'topThreads'];

export const options = {
    scenarios: {
        dashboard_home: {
            executor: 'ramping-vus',
            startVUs: 0,
            stages: [
                { duration: cfg.rampUp, target: cfg.vus },
                { duration: cfg.duration, target: cfg.vus },
                { duration: cfg.rampDown, target: 0 },
            ],
            gracefulRampDown: '30s',
            gracefulStop: '30s',
        },
    },
    thresholds: {
        'http_req_failed{type:home}': ['rate<0.01'],
        'http_req_duration{endpoint:dashboard_home}': ['p(95)<500', 'p(99)<1500'],
        home_success_rate: ['rate>0.99'],
        'checks{check_group:home_ok}': ['rate>0.99'],
        'check_runs{check_group:home_ok}': ['count>0'],
        'http_req_failed{step:login}': ['rate<0.05'],
    },
    summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
    discardResponseBodies: false,
};

export function setup() {
    const ok = login(cfg);
    if (!ok) {
        throw new Error(
            'dashboard-home.js setup login failed — refusing to run without a session. ' +
            'Verify the SUT is up at ' + cfg.baseUrl + ' with AUTH_TEST_MODE=1.',
        );
    }
    const cookies = http.cookieJar().cookiesForURL(cfg.baseUrl);
    const tokenName = cookies['next-auth.session-token']
        ? 'next-auth.session-token'
        : '__Secure-next-auth.session-token';
    const tokenArr = cookies[tokenName];
    if (!Array.isArray(tokenArr) || tokenArr.length === 0) {
        throw new Error('login succeeded but no session cookie surfaced in the jar');
    }
    return { tokenName, tokenValue: tokenArr[0] };
}

export default function dashboardHomeIteration(data) {
    const base = `${cfg.baseUrl}/api/t/${cfg.tenant}`;
    const auth = { cookies: { [data.tokenName]: data.tokenValue } };

    group('read:dashboard_home', () => {
        const r = http.get(`${base}/dashboard/home`, {
            ...auth,
            tags: { type: 'home', endpoint: 'dashboard_home' },
        });
        const ok = check(
            r,
            {
                'home 200': (res) => res.status === 200,
                'every block present and none unavailable': (res) => {
                    try {
                        const j = res.json();
                        return BLOCKS.every(
                            (b) => j[b] && typeof j[b].state === 'string' && j[b].state !== 'unavailable',
                        );
                    } catch (_e) {
                        return false;
                    }
                },
            },
            { check_group: 'home_ok' },
        );
        checkRuns.add(1, { check_group: 'home_ok' });
        homeRequests.add(1);
        homeSuccessRate.add(ok);
    });

    // One dashboard open per VU every 1s — a person does not refresh Табло
    // four times a second, so this is already well above real arrival.
    sleep(1);
}

export function handleSummary(data) {
    return {
        stdout: textSummary(data, { indent: ' ', enableColors: true }),
        'tests/load/results/dashboard-home-summary.json': JSON.stringify(data, null, 2),
    };
}
