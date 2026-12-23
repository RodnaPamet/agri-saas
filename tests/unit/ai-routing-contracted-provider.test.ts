/**
 * Every AI request leaves only for the provider people agreed to.
 *
 * The consent screen names ONE provider (`AI_PROVIDER_NAME`, Anthropic). The
 * route table used to fail the assistant over to OpenRouter and run cheap work
 * on Groq; neither was configured in production, so on an Anthropic failure
 * the whole prompt was POSTed to openrouter.ai with the placeholder
 * `AI_API_KEY` and came back 401 — a failover that could not succeed, sending
 * data to a company nobody agreed to.
 *
 * Two layers, each tested here:
 *   1. the TABLE — derived from `routeTable()`, so a new task or target is
 *      covered the day it exists: every external target is the contracted
 *      provider, and Claude models still back each other up;
 *   2. `providerForTarget` — since #3766 every non-Claude target is built
 *      against the operator's own `AI_BASE_URL` and refused unless that is
 *      local, so a target named for a hosted service sends it nothing.
 */
const constructed: string[] = [];
const mockEnv: Record<string, unknown> = {
    ANTHROPIC_API_KEY: 'sk-anthropic',
    ANTHROPIC_BASE_URL: undefined,
    AI_API_KEY: 'ollama',
    AI_BASE_URL: 'http://localhost:11434/v1',
    AI_EMBED_MODEL: 'nomic-embed-text',
};
jest.mock('@/env', () => ({ env: mockEnv }));
jest.mock('@/app-layer/ai/provider/openai-compatible-provider', () => {
    class AiProviderError extends Error {
        constructor(public backend: string, message: string) {
            super(message);
        }
    }
    return {
        AiProviderError,
        OpenAiCompatibleProvider: class {
            constructor(cfg: { backend: string; baseURL: string }) {
                constructed.push(`${cfg.backend} ${cfg.baseURL}`);
            }
        },
    };
});
jest.mock('@/app-layer/ai/provider/claude-provider', () => ({
    ClaudeProvider: class {
        constructor() {
            constructed.push('claude');
        }
    },
}));

import { providerForTarget, routeTable, type AiRouteTarget } from '@/app-layer/ai/routing';
import { isExternalBackend } from '@/lib/security/ai-redaction';
import { AI_PROVIDER_NAME } from '@/lib/legal/ai-consent';

/** Which company each backend sends to. Only `claude` is the named provider. */
const COMPANY: Record<string, string> = { claude: 'Anthropic' };

const entries = Object.entries(routeTable());
const targetsOf = (r: (typeof entries)[number][1]): AiRouteTarget[] => [
    { backend: r.backend, model: r.model },
    ...r.failover,
];

beforeEach(() => {
    constructed.length = 0;
    mockEnv.AI_BASE_URL = 'http://localhost:11434/v1';
});

describe('the route table', () => {
    it('covers every task, and the consent screen names Anthropic', () => {
        // A floor, so an extraction that stopped finding routes fails rather
        // than passing over nothing.
        expect(entries.length).toBeGreaterThanOrEqual(9);
        expect(AI_PROVIDER_NAME).toBe('Anthropic');
    });

    it.each(entries)('%s: every external target is the contracted provider', (_task, route) => {
        for (const t of targetsOf(route)) {
            if (!isExternalBackend(t.backend)) continue;
            expect({ task: _task, backend: t.backend, company: COMPANY[t.backend] ?? 'NOT CONTRACTED' })
                .toEqual({ task: _task, backend: t.backend, company: AI_PROVIDER_NAME });
        }
    });

    it.each(entries)('%s: a Claude primary still fails over to a different Claude model', (_task, route) => {
        if (route.backend !== 'claude') return;
        const backup = route.failover.find((t) => t.backend === 'claude' && t.model !== route.model);
        expect(backup).toBeDefined();
    });

    it('Sonnet and Haiku back each other up on the assistant', () => {
        const t = routeTable();
        expect(t['copilot-chat'].model).toMatch(/sonnet/);
        expect(t['copilot-chat'].failover.map((f) => f.model)).toEqual([expect.stringMatching(/haiku/)]);
        expect(t['copilot-tool-select'].model).toMatch(/haiku/);
        expect(t['copilot-tool-select'].failover.map((f) => f.model)).toEqual([expect.stringMatching(/sonnet/)]);
    });
});

/**
 * `AiRouteTarget` admits only `claude` | `ollama` since #3766, so the type
 * already refuses a hosted name in the table; these cases go past the type to
 * pin what the code does if one arrived anyway.
 */
const asTarget = (backend: string): AiRouteTarget => ({ backend, model: 'x' }) as unknown as AiRouteTarget;

describe('providerForTarget sends nothing to a hosted service by any other name', () => {
    // Since #3766 every non-Claude target is the operator's OWN host: whatever
    // backend a target names, it is built against `AI_BASE_URL`, and refused
    // unless that address is this machine or network.
    it.each(['openrouter', 'groq', 'together', 'ollama'] as const)(
        '%s with a hosted AI_BASE_URL: throws, and constructs nothing',
        (backend) => {
            mockEnv.AI_BASE_URL = 'https://openrouter.ai/api/v1';
            expect(() => providerForTarget(asTarget(backend))).toThrow(/AI_BASE_URL/);
            expect(constructed).toEqual([]);
        },
    );

    it.each(['openrouter', 'groq', 'together'] as const)(
        '%s with a local AI_BASE_URL goes to that local host, never to its own service',
        (backend) => {
            providerForTarget(asTarget(backend));
            expect(constructed).toEqual(['ollama http://localhost:11434/v1']);
        },
    );

    it('the local backend and Claude still construct', () => {
        providerForTarget({ backend: 'ollama', model: 'qwen3:1.7b' });
        providerForTarget({ backend: 'claude', model: 'claude-haiku-4-5' });
        expect(constructed).toEqual(['ollama http://localhost:11434/v1', 'claude']);
    });
});
