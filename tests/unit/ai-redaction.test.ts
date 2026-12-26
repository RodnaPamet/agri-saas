/**
 * AI PII redaction for external calls — unit tests.
 */
import {
    redactForExternal,
    rehydrate,
    isExternalBackend,
} from '@/lib/security/ai-redaction';
import type { AiMessage } from '@/app-layer/ai/provider/types';

function msg(content: string): AiMessage {
    return { role: 'user', content };
}

describe('redactForExternal', () => {
    it('replaces email + lat/long with placeholders (no raw values remain)', () => {
        const messages = [
            msg('Contact me at jane.doe@farm.example and my field is at 12.9716, 77.5946.'),
        ];
        const { messages: out, map } = redactForExternal(messages);
        const sent = out[0].content;
        expect(sent).not.toContain('jane.doe@farm.example');
        expect(sent).not.toContain('12.9716, 77.5946');
        expect(sent).toMatch(/\[EMAIL_1\]/);
        expect(sent).toMatch(/\[COORD_1\]/);
        // Map is the reverse lookup.
        expect(Object.values(map)).toContain('jane.doe@farm.example');
    });

    it('redacts phone numbers', () => {
        const { messages: out, map } = redactForExternal([msg('Call +1 (555) 123-4567 today')]);
        expect(out[0].content).not.toContain('555');
        expect(out[0].content).toMatch(/\[PHONE_1\]/);
        expect(Object.keys(map)).toHaveLength(1);
    });

    it('a record\'s dates and amounts reach the model, and a phone beside them does not (#3904)', () => {
        const row = JSON.stringify({ due: '2026-12-10T09:00:00.000Z', at: '2026-12-10T09:00:00+02:00', day: '2026-12-10', amount: 18420.55, qty: 1234567.5 });
        expect(redactForExternal([msg(row)]).messages[0].content).toBe(row);
        const sent = redactForExternal([msg('На 2026-12-10T09:00 се обади на 0888 123 456 за 18420.55 евро')]).messages[0].content;
        expect(sent).toBe('На 2026-12-10T09:00 се обади на [PHONE_1] за 18420.55 евро');
    });

    it('two days written together are both dates', () => {
        for (const said of ['от 10.11.2026-12.11.2026', '10.11.2026 до 2026-11-12.', '1/12/26, 2/12/26']) {
            expect(redactForExternal([msg(said)]).messages[0].content).toBe(said);
        }
    });

    it('a phone or a coordinate with a dot in it stays hidden', () => {
        for (const secret of ['0888.12.34.56', '0888-12-34-56', '0888 12.34.56', '359-88-12-3456', '+359 88.12 345', '359.8881234', '(02) 987.65 43', '42.697708', '0888 123.45']) {
            const { messages: out, map } = redactForExternal([msg(`виж ${secret} там`)]);
            expect([secret, out[0].content.includes(secret), Object.keys(map).length]).toEqual([secret, false, 1]);
        }
    });

    it('reuses one placeholder for a repeated value', () => {
        const { messages: out, map } = redactForExternal([
            msg('a@b.com and again a@b.com'),
        ]);
        expect(out[0].content).toBe('[EMAIL_1] and again [EMAIL_1]');
        expect(Object.keys(map)).toHaveLength(1);
    });

    it('redacts caller-supplied sensitive terms (longest-first)', () => {
        const { messages: out, map } = redactForExternal(
            [msg('Acme Holdings Ltd signed; Acme is the parent.')],
            { sensitiveTerms: ['Acme', 'Acme Holdings Ltd'] },
        );
        // The longer term wins for its span.
        expect(out[0].content).toContain('[TERM_1]'); // Acme Holdings Ltd
        expect(map['[TERM_1]']).toBe('Acme Holdings Ltd');
    });

    it('returns an empty map when there is no PII', () => {
        const { map } = redactForExternal([msg('how much nitrogen for wheat?')]);
        expect(Object.keys(map)).toHaveLength(0);
    });
});

describe('rehydrate', () => {
    it('restores placeholders in a response', () => {
        const { map } = redactForExternal([msg('email a@b.com here')]);
        const modelResponse = 'I will email [EMAIL_1] for you.';
        expect(rehydrate(modelResponse, map)).toBe('I will email a@b.com for you.');
    });

    it('round-trips: redact then rehydrate returns original', () => {
        const original = 'Reach jane@farm.io at 12.34567, 76.54321 or +1 555 987 6543.';
        const { messages: out, map } = redactForExternal([msg(original)]);
        expect(rehydrate(out[0].content, map)).toBe(original);
    });

    it('is a no-op with an empty map', () => {
        expect(rehydrate('nothing to do', {})).toBe('nothing to do');
    });
});

describe('isExternalBackend', () => {
    it('treats ollama as local and everything else as external', () => {
        expect(isExternalBackend('ollama')).toBe(false);
        expect(isExternalBackend('claude')).toBe(true);
        expect(isExternalBackend('openrouter')).toBe(true);
        expect(isExternalBackend('groq')).toBe(true);
        expect(isExternalBackend('together')).toBe(true);
    });
});

// #3467 — a date typed the Bulgarian way reached the model as [PHONE_1], so
// the assistant could not fill a journal record's date.
describe('dates are not phone numbers (#3467)', () => {
    const one = (text: string) =>
        redactForExternal([{ role: 'user', content: text }]).messages[0]?.content ?? '';

    it.each([
        'Децис в доза 10мл на дата 10.11.2026 на всички блокове с пшеница',
        'на 15.11.2026 пръсках пшеницата с ревистар',
        'пръскане на 10.11.26',
        'на 10/11/2026',
        'на 10-11-2026',
        'на 2026-11-10',
    ])('%s reaches the model as typed', (text) => {
        expect(one(text)).toBe(text);
    });

    it('a phone beside a date is still redacted, and the date kept', () => {
        const out = one('на 10.11.2026 звъннете на 0888 123 456');
        expect(out).toContain('10.11.2026');
        expect(out).not.toContain('0888 123 456');
        expect(out).toMatch(/\[PHONE_1\]/);
    });

    it('control: a phone alone is still redacted', () => {
        expect(one('+359 88 812 3456')).toBe('[PHONE_1]');
        expect(one('0888123456')).toBe('[PHONE_1]');
    });

    it('the round trip gives the date back untouched', () => {
        const { messages, map } = redactForExternal([{ role: 'user', content: 'на 10.11.2026, тел. 0888 123 456' }]);
        expect(rehydrate(messages[0]?.content ?? '', map)).toBe('на 10.11.2026, тел. 0888 123 456');
    });
});
