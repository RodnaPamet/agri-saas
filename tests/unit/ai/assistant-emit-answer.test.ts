/**
 * `emitAnswer` — the behavioural half of the egress control (#2578).
 *
 * The guard counts construction sites; this asserts the BYTES. A secret must
 * not appear in anything sent, which is the only question that matters.
 */
import { emitAnswer } from '@/app-layer/ai/assistant/emit-answer';

// AWS's own published example key — a valid SHAPE that is not a credential.
// This comment does NOT spell it; `detect-secrets.sh` reads bytes and its
// marker is per line, so prose describes the value and never repeats it.
const AWS_EXAMPLE = 'AKIAIOSFODNN7EXAMPLE'; // pragma: allowlist secret -- AWS's published example

const collect = (): { sent: string[]; send: (c: string) => void } => {
    const sent: string[] = [];
    return { sent, send: (c) => sent.push(c) };
};
const types = (sent: string[]): string[] =>
    sent.map((c) => (JSON.parse(c.replace(/^data: /, '').trim()) as { type: string }).type);

describe('emitAnswer (#2578)', () => {
    it('sends a clean answer, once', async () => {
        const { sent, send } = collect();
        const out = await emitAnswer(send, 'Поливайте рано сутрин.', { tenantId: 't1' });
        expect(out).toEqual({ sent: true, ruleIds: [] });
        expect(types(sent)).toEqual(['answer']);
        expect(sent[0]).toContain('Поливайте рано сутрин.');
    });

    it('a secret-shaped answer is DISCARDED, and appears in no byte sent', async () => {
        const { sent, send } = collect();
        const out = await emitAnswer(send, `Ключът е ${AWS_EXAMPLE}`, { tenantId: 't1' });
        expect(out.sent).toBe(false);
        expect(out.ruleIds.length).toBeGreaterThan(0);
        expect(types(sent)).toEqual(['refusal']);
        const raw = sent.join('');
        expect(raw).not.toContain(AWS_EXAMPLE);
        // Not even a recognisable prefix — a partly-shown credential is a
        // credential with a hint attached.
        expect(raw).not.toContain(AWS_EXAMPLE.slice(0, 8));
        // And the refusal still reads as a sentence, in Bulgarian.
        expect(raw).toMatch(/[Ѐ-ӿ]/);
    });

    it('the ruleIds it returns name RULES, never the matched text', async () => {
        const { send } = collect();
        const out = await emitAnswer(send, `x ${AWS_EXAMPLE} y`, { tenantId: 't1' });
        for (const id of out.ruleIds) {
            expect(id).not.toContain(AWS_EXAMPLE);
            expect(id).not.toContain(AWS_EXAMPLE.slice(0, 8));
        }
    });

    it('a secret in a LINK LABEL discards the whole answer', async () => {
        // The door the links field opens. A label comes from a farm record's
        // own field, so it is outgoing text by the same route the answer is —
        // scanning the prose alone would leave it open.
        //
        // And the WHOLE answer goes, not just the link: if one field of the
        // data is secret-shaped, prose written from that data is not
        // trustworthy either. "DISCARD, never redact" is the one decision
        // this module makes.
        const { sent, send } = collect();
        const out = await emitAnswer(send, 'Ето задачите.', {
            tenantId: 't1',
            links: [{ route: '/farm-tasks/a1', label: `key ${AWS_EXAMPLE}` }],
        });
        expect(out.sent).toBe(false);
        expect(types(sent)).toEqual(['refusal']);
        const raw = sent.join('');
        expect(raw).not.toContain(AWS_EXAMPLE);
        expect(raw).not.toContain(AWS_EXAMPLE.slice(0, 8));
        // Not even the clean prose survived.
        expect(raw).not.toContain('Ето задачите.');
    });

    it('clean links ride along, and are ABSENT rather than empty when there are none', async () => {
        const withLinks = collect();
        await emitAnswer(withLinks.send, 'Две задачи.', {
            tenantId: 't1',
            links: [{ route: '/farm-tasks/a1', label: 'Пръскане' }],
        });
        const ev = JSON.parse(withLinks.sent[0].replace(/^data: /, '').trim()) as Record<string, unknown>;
        expect(ev.links).toEqual([{ route: '/farm-tasks/a1', label: 'Пръскане' }]);

        const none = collect();
        await emitAnswer(none.send, 'Нищо.', { tenantId: 't1', links: [] });
        const ev2 = JSON.parse(none.sent[0].replace(/^data: /, '').trim()) as Record<string, unknown>;
        // A client should not have to distinguish "no links" from "omitted".
        expect('links' in ev2).toBe(false);
    });

    it('a secret in a DRAFT FIELD discards the whole answer', async () => {
        // The door phase 2 opens. A draft's `title` and `notes` are prose the
        // model wrote FROM farm data, so they are outgoing text by the same
        // route the answer is. The draft is serialised whole for the scan, so
        // a secret in any field is caught rather than only in the ones a
        // hand-written list happened to name.
        const { sent, send } = collect();
        const out = await emitAnswer(send, 'Подготвих запис.', {
            tenantId: 't1',
            proposal: {
                kind: 'treatment',
                draft: { type: 'OBSERVATION', title: 'x', notes: `key ${AWS_EXAMPLE}` },
            },
        });
        expect(out.sent).toBe(false);
        expect(types(sent)).toEqual(['refusal']);
        const raw = sent.join('');
        expect(raw).not.toContain(AWS_EXAMPLE);
        expect(raw).not.toContain(AWS_EXAMPLE.slice(0, 8));
        expect(raw).not.toContain('Подготвих запис.');
    });

    it('a clean draft rides along, and is ABSENT when there is none', async () => {
        const withDraft = collect();
        await emitAnswer(withDraft.send, 'Подготвих запис.', {
            tenantId: 't1',
            proposal: { kind: 'treatment', draft: { kind: 'SPRAY', title: 'Оглед' } },
        });
        const ev = JSON.parse(withDraft.sent[0].replace(/^data: /, '').trim()) as Record<string, unknown>;
        expect(ev.proposal).toEqual({
            kind: 'treatment',
            draft: { kind: 'SPRAY', title: 'Оглед' },
        });

        const none = collect();
        await emitAnswer(none.send, 'Нищо.', { tenantId: 't1', proposal: null });
        const ev2 = JSON.parse(none.sent[0].replace(/^data: /, '').trim()) as Record<string, unknown>;
        expect('proposal' in ev2).toBe(false);
    });

    it('every prepared form is scanned, not only the last one', async () => {
        const clean = { kind: 'activity' as const, draft: { title: 'Оран' } };
        const { sent, send } = collect();
        const out = await emitAnswer(send, 'Подготвих два записа.', {
            tenantId: 't1',
            proposal: clean,
            proposals: [
                { id: 'a', kind: 'activity', draft: { title: 'x', notes: `key ${AWS_EXAMPLE}` } },
                { id: 'b', ...clean },
            ],
        });
        expect(out.sent).toBe(false);
        expect(types(sent)).toEqual(['refusal']);
        expect(sent.join('')).not.toContain(AWS_EXAMPLE.slice(0, 8));
    });

    it('several forms ride along in order, and are ABSENT when there are none', async () => {
        const proposals = [
            { id: 'a', kind: 'activity' as const, draft: { title: 'Оран' } },
            { id: 'b', kind: 'cost' as const, draft: { amount: 5 } },
        ];
        const some = collect();
        await emitAnswer(some.send, 'Подготвих два записа.', { tenantId: 't1', proposals });
        expect(JSON.parse(some.sent[0].replace(/^data: /, '').trim())).toMatchObject({ proposals });

        const none = collect();
        await emitAnswer(none.send, 'Нищо.', { tenantId: 't1', proposals: [] });
        expect('proposals' in JSON.parse(none.sent[0].replace(/^data: /, '').trim())).toBe(false);
    });

    it('an empty or whitespace answer is no-grounding, not an empty bubble', async () => {
        for (const text of ['', '   ', '\n\t ']) {
            const { sent, send } = collect();
            const out = await emitAnswer(send, text, { tenantId: 't1' });
            expect(out.sent).toBe(false);
            expect(types(sent)).toEqual(['refusal']);
            expect(sent[0]).toContain('ASSISTANT_NO_GROUNDING');
        }
    });

    it('does NOT emit a terminal event — ending a turn belongs to the caller', async () => {
        // Burying `done` here is how a stream ends twice.
        const { sent, send } = collect();
        await emitAnswer(send, 'ок', { tenantId: 't1' });
        expect(types(sent)).not.toContain('done');
    });
});

describe('emitAnswer carries the promotions block (#3159)', () => {
    const collect = (): { sent: string[]; send: (c: string) => void } => {
        const sent: string[] = [];
        return { sent, send: (c) => sent.push(c) };
    };
    const event = (c: string) => JSON.parse(c.replace(/^data: /, '').trim()) as Record<string, unknown>;
    const promotion = {
        id: 'pr_1',
        company: 'Агро ООД',
        product: 'Тестов фунгицид',
        details: '10% отстъпка до края на месеца',
        validTo: '2026-11-30',
        safetyWording: 'Използвайте продуктите за растителна защита безопасно.',
    };

    it('puts the block on the answer — it was dropped at this choke point before', async () => {
        const { sent, send } = collect();
        await emitAnswer(send, 'Пръскайте при сухо време.', { tenantId: 't1', promotions: [promotion] });
        expect(event(sent[0] as string)).toMatchObject({ type: 'answer', promotions: [promotion] });
    });

    it('leaves an empty list OFF the event, as links', async () => {
        const { sent, send } = collect();
        await emitAnswer(send, 'Да.', { tenantId: 't1', promotions: [] });
        expect(event(sent[0] as string)).not.toHaveProperty('promotions');
    });

    it('a secret-shaped word in a promotion discards the whole answer', async () => {
        const { sent, send } = collect();
        const out = await emitAnswer(send, 'Да.', {
            tenantId: 't1',
            promotions: [{ ...promotion, details: `код ${AWS_EXAMPLE}` }],
        });
        expect(out.sent).toBe(false);
        expect(sent.join('')).not.toContain(AWS_EXAMPLE);
    });
});

describe('emitAnswer carries the screen to open (#3897)', () => {
    const answered = async (meta: object) => {
        const sent: string[] = [];
        const out = await emitAnswer((c) => sent.push(c), 'Отварям.', { tenantId: 't1', ...meta });
        return { out, raw: sent.join(''), event: JSON.parse(sent[0]!.replace(/^data: /, '').trim()) as object };
    };
    const target = { key: 'map.open-block', label: 'Север', params: {}, web: '/locations/loc1', mode: 'now' as const };

    it('the screen, or the places to choose between, are on the answer', async () => {
        expect((await answered({ open: target })).event).toMatchObject({ type: 'answer', open: target });
        expect((await answered({ choices: [target] })).event).toMatchObject({ choices: [target] });
    });

    it('nothing to open leaves both off the event', async () => {
        const { event } = await answered({ open: null, choices: [], replies: [] });
        expect(event).not.toHaveProperty('replies');
        expect((await answered({ replies: ['Пшеница'] })).event).toMatchObject({ replies: ['Пшеница'] });
        expect(event).not.toHaveProperty('open');
        expect(event).not.toHaveProperty('choices');
    });

    it('a secret-shaped name of a record discards the answer, as anywhere else', async () => {
        const named = { ...target, label: AWS_EXAMPLE };
        for (const meta of [{ open: named }, { choices: [named] }]) {
            const { out, raw } = await answered(meta);
            expect(out.sent).toBe(false);
            expect(raw).not.toContain(AWS_EXAMPLE);
        }
    });
});
