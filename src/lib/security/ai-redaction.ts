/**
 * PII redaction for EXTERNAL AI calls (feat/ai-guardrails).
 *
 * Before any prompt leaves the box to a HOSTED model (claude / openrouter
 * / groq / together / openai-compatible), this module replaces detected
 * PII with stable, reversible placeholders and returns a rehydration map.
 * After the model responds, `rehydrate()` restores the real values in the
 * RESPONSE so the user sees their own data back — the placeholder round-trip
 * is invisible to the caller.
 *
 * LOCAL backends (ollama) keep data on the box, so callers skip redaction
 * entirely (`completeWithRouting` only redacts when the resolved backend
 * is external).
 *
 * Detected categories:
 *   • emails            → [EMAIL_n]
 *   • phone numbers     → [PHONE_n]
 *   • lat/long pairs    → [COORD_n]   (precise field coordinates)
 *   • caller-supplied   → [TERM_n]    (contract terms / identifiers via
 *     sensitive spans      opts.sensitiveTerms — longest-first so nested
 *                          terms don't partially match)
 *
 * Placeholders are STABLE within a single call: the same value always maps
 * to the same placeholder, so the model can reason about "the same person"
 * across turns. The map is per-call (not persisted) — it lives only for the
 * duration of one completion.
 *
 * Determinism: redaction is pure + side-effect-free. The same input +
 * sensitiveTerms produces the same output + map.
 */
import type { AiMessage } from '@/app-layer/ai/provider/types';

/** Reverse lookup: placeholder → original value. */
export type RedactionMap = Record<string, string>;

export interface RedactOptions {
    /**
     * Extra exact spans to redact (e.g. contract numbers, party names the
     * caller knows are sensitive). Matched literally, longest-first.
     */
    sensitiveTerms?: string[];
}

export interface RedactResult {
    messages: AiMessage[];
    map: RedactionMap;
}

// ─── Detectors ───────────────────────────────────────────────────

// Email — conservative RFC-ish; good enough for redaction (false
// positives are harmless — they just get a placeholder).
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// Phone — international + grouped forms. Requires at least 7 digits so a
// short number / year is not mistaken for a phone.
const PHONE_RE = /(?:\+?\d[\d\s().-]{6,}\d)/g;

// A calendar date as people type it — «10.11.2026», «10.11.26», «10/11/2026»,
// «10-11-2026», «2026-11-10» — which PHONE_RE above also matches: a digit, six
// or more of [digits . / -], a digit. #3467: every Bulgarian date reached the
// model as [PHONE_n], so it could not fill a journal record's date and asked
// again, or invented one. A date is not personal data here: it is the day a
// field was sprayed, which the record exists to carry. So dates are set aside
// before phones are looked for, and put back after.
//
// With its time as well: a record's «2026-12-10T09:00:00.000Z» has a letter
// where the word would end, so every date a tool read was still masked (#3904).
// Never inside a phone: «0888.12.34.56» holds «12.34.56».
const DATE_RE = /(?<!(?<!\d)(?:0\d{2,3}|359)[ ./-])\b(?:\d{1,2}[./-]\d{1,2}[./-](?:\d{4}|\d{2})|(?:19|20)\d{2}-\d{1,2}-\d{1,2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?)\b(?!\.\d)/g;

// An amount or a quantity: «18420.55». PHONE_RE takes eight characters of
// digits and dots for a phone. At most two decimals, because a coordinate has
// more and stays hidden, and nothing beside it that a grouped phone would have.
const AMOUNT_RE = /(?<![\d.+(-]|\d\s)(?!359\.)(?:0|[1-9]\d{0,8})\.\d{1,2}(?![\d.)-]|\s\d)/g;

// Coordinate pair — "lat, long" with decimals, e.g. "12.9716, 77.5946".
// Both components decimal so plain integer pairs are not caught.
const COORD_RE = /-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}/g;

/**
 * A redactor accumulates value→placeholder mappings across all messages
 * in one call so the same value reuses one placeholder.
 */
class Redactor {
    readonly map: RedactionMap = {};
    private readonly seen = new Map<string, string>();
    private counters: Record<string, number> = {};

    /** Allocate (or reuse) a placeholder for `value` under `prefix`. */
    private placeholder(prefix: string, value: string): string {
        const existing = this.seen.get(value);
        if (existing) return existing;
        const n = (this.counters[prefix] ?? 0) + 1;
        this.counters[prefix] = n;
        const token = `[${prefix}_${n}]`;
        this.seen.set(value, token);
        this.map[token] = value;
        return token;
    }

    /** Redact one string: caller terms first, then coords, phones, emails. */
    redact(text: string, sensitiveTerms: string[]): string {
        let out = text;
        // Caller terms — longest first so "Acme Holdings Ltd" wins over "Acme".
        for (const term of [...sensitiveTerms].sort((a, b) => b.length - a.length)) {
            if (!term) continue;
            if (out.includes(term)) {
                out = out.split(term).join(this.placeholder('TERM', term));
            }
        }
        // Order matters: coords before phones (a coord pair contains
        // digit runs a phone matcher could grab); emails last.
        out = out.replace(COORD_RE, (m) => this.placeholder('COORD', m));
        out = out.replace(EMAIL_RE, (m) => this.placeholder('EMAIL', m));
        // Dates and amounts out of the phone matcher's reach, then back (see DATE_RE). The
        // stand-in is private-use characters, which no detector here matches,
        // so a phone next to a date is still found on its own.
        const kept: string[] = [];
        const setAside = (m: string) => `\uE000${kept.push(m) - 1}\uE001`;
        out = out.replace(DATE_RE, setAside).replace(AMOUNT_RE, setAside);
        out = out.replace(PHONE_RE, (m) => this.placeholder('PHONE', m.trim()));
        out = out.replace(/\uE000(\d+)\uE001/g, (_, i: string) => kept[Number(i)] ?? '');
        return out;
    }
}

/**
 * Redact PII from a message array for an external call. Returns the
 * redacted messages + a rehydration map. The map is empty when nothing
 * was detected — callers use that to decide "prefer local" routing.
 */
export function redactForExternal(messages: AiMessage[], opts?: RedactOptions): RedactResult {
    const redactor = new Redactor();
    const terms = opts?.sensitiveTerms ?? [];
    const redacted = messages.map((m): AiMessage => ({
        ...m,
        content: redactor.redact(m.content, terms),
    }));
    return { messages: redacted, map: redactor.map };
}

/**
 * Restore placeholders in `text` back to their original values using the
 * map produced by `redactForExternal`. Safe to call with an empty map (a
 * no-op). Used on the model's response text/parsed-JSON string.
 */
export function rehydrate(text: string, map: RedactionMap): string {
    if (!text) return text;
    let out = text;
    for (const [token, value] of Object.entries(map)) {
        if (out.includes(token)) {
            out = out.split(token).join(value);
        }
    }
    return out;
}

/** Whether a backend is EXTERNAL (data leaves the box) vs LOCAL. */
export function isExternalBackend(backend: string): boolean {
    return backend !== 'ollama';
}
