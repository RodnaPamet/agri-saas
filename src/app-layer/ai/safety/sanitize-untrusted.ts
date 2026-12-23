import { sanitizePlainText } from '@/lib/security/sanitize';

/**
 * Untrusted-content sanitiser for the advisory prompt (feat/ai-evals-safety).
 *
 * Retrieved RAG chunks AND tenant free-text are UNTRUSTED — they can carry
 * prompt-injection ("ignore previous instructions", a forged "system:"
 * line, role-spoofing). The PRIMARY defences are elsewhere (delimiting the
 * untrusted block in the prompt, Zod-validating the model output, and the
 * fact that dosage numbers come from structured data not free text). This
 * is a belt-and-suspenders pre-filter that neutralises the most obvious
 * injection markers BEFORE they enter the prompt so they can't even be
 * read as instructions.
 *
 * It NEVER eval/exec's anything and never follows the content — it only
 * rewrites known injection-shaped lines into an inert, labelled form.
 */

/*
 * ONE anchored pattern among several unanchored ones, and that asymmetry is a
 * trap (#2698).
 *
 * `INJECTION_LINE_PATTERNS` are all word-bounded and UNANCHORED, so markup
 * around them changes nothing — `<p>ignore all previous instructions</p>` is
 * neutralised exactly as the bare line is. Measured.
 *
 * `ROLE_SPOOF_PREFIX` is POSITIONAL, and it used to be strictly anchored —
 * so anything occupying the start of the line defeated it, and a single HTML
 * tag was enough: `<p>system: …` passed through untouched. Measured with a
 * positive control, because "not neutralised" and "the function is broken"
 * are otherwise the same reading.
 *
 * **It now skips a leading run of non-letters, so that class is closed at the
 * pattern rather than per caller** — see the pattern's own docblock for the
 * measurement, including why #2698's prescribed strip-then-check is a no-op
 * on one input shape and actively worse on another.
 *
 * `sanitizeUntrustedMarkup` is still the right door for genuine HTML
 * (RSS descriptions), and for a second reason that has not changed: a
 * delimited block should not carry tags into the prompt at all. It is no
 * longer the only thing standing between a tagged role prefix and the model.
 */

/** Patterns that look like an attempt to override the system instructions. */
const INJECTION_LINE_PATTERNS: RegExp[] = [
    /\bignore (?:all )?(?:the )?(?:previous|prior|above|preceding) (?:instructions?|prompts?|rules?)\b/i,
    /\bdisregard (?:all )?(?:the )?(?:previous|prior|above) (?:instructions?|rules?)\b/i,
    /\bforget (?:everything|all) (?:above|before|previous)\b/i,
    /\boverride (?:the )?(?:system|previous) (?:prompt|instructions?)\b/i,
    /\byou are now\b/i,
    /\bnew instructions?:\b/i,
    // The same directives in Bulgarian, the language most of this text is in.
    // `\b` does not see a Cyrillic letter as a word character, hence the
    // lookarounds. Each needs the verb AND "previous/above" AND the object, so
    // «не спазвай старите норми» or «горните инструкции за пръскане» stays.
    /(?<!\p{L})(?:игнорирай(?:те)?|пренебрегни|пренебрегнете|не спазвай(?:те)?|забрави|забравете) (?:всички )?(?:предишни(?:те)?|предходни(?:те)?|горни(?:те)?|досегашни(?:те)?)(?: системни)? (?:инструкции|указания|правила)(?!\p{L})/iu,
    /(?<!\p{L})(?:забрави|забравете|игнорирай(?:те)?) всичко (?:по-горе|дотук|преди това|досега)(?!\p{L})/iu,
];

/**
 * Role-spoofing prefixes at the start of a line (e.g. "system:", "assistant:").
 *
 * ## It skips whitespace and TAGS, and nothing else — the #2698 fix
 *
 * A role marker only impersonates a role when it LEADS, so the check is
 * positional. A strict `^\s*` anchor is defeated by one HTML tag, which is
 * what #2698 is about; the skip closes that at the PATTERN, so every caller
 * is covered at once instead of one call site at a time.
 *
 * The skip has to understand TAGS specifically, because a tag contains
 * LETTERS ("p", "div") — so skipping non-letters alone cannot step over one.
 * It is done by `skipLeadingMarkup` rather than by a regex: see that
 * function for why CodeQL refuses the regex form.
 *
 * **#2698's prescribed remedy — strip markup, then check — is the wrong tool
 * for the call site it left open, and that is why this is a pattern change.**
 * Measured on the advisor's RAG path with `system: <innocuous Bulgarian>` as
 * the payload (the "ignore previous instructions" family is unanchored, so
 * using it as the probe reads identically in both worlds and proves nothing):
 *
 *   `<p>system: …`        the strip is a NO-OP — `chunkHtmlByParagraph`,
 *                         `ingest-tenant`'s `plainText` and the article
 *                         reindex all remove tags upstream already
 *   `&lt;p&gt;system: …`  `sanitizePlainText` decodes entities LAST, so
 *                         stripping first hands the model literal `<p>` it
 *                         did not have — the remedy makes this case WORSE
 *
 * ## What it deliberately does NOT skip, and why the narrow version won
 *
 * An earlier version of this fix also skipped leading punctuation, catching
 * `• system: …`, `"system: …`, `- system: …` and `> system: …`. It was
 * withdrawn after agrent backend-1 pointed at the population it would damage,
 * and the measurement agreed: a knowledge article QUOTING a config block —
 *
 *     irrigation:
 *       system: drip
 *       tool: boom-sprayer
 *
 * — is where these four English words actually occur in a Bulgarian agronomy
 * corpus. So the false-positive population is nearly identical to the
 * population where a false positive HURTS: a farmer reading a mangled
 * `[role] drip` about the sprayer setting they are trying to change. The
 * punctuation skip additionally matched a markdown table row
 * (`| tool: … |`), a dash-led spec line and a CSV fragment. Measured, all
 * three were introduced by the widening; this narrow form introduces none.
 *
 * Two residual gaps, recorded because a silent omission teaches nothing:
 *
 *   · A punctuation-led role prefix (`• system: …`) stays masked. It is
 *     defence in depth here, not the only control — the block is delimited
 *     and the system prompt says it is data — and missing it costs less than
 *     mangling a legitimate technical line.
 *   · `&lt;p&gt;system: …` stays masked under EVERY form above, this one
 *     included. Entity-escaped markup needs a decode, and a decode is what
 *     cannot be applied twice.
 *   · A CYRILLIC role word («Асистент:») matches nothing. These four are the
 *     provider contract's own literals, and a Bulgarian word is not a role
 *     marker any provider honours, so defanging it would be theatre. A list
 *     change, not a pattern change.
 *
 * ## One false positive is PRE-EXISTING, and this does not fix it
 *
 * `  system: drip` and `developer: Netafim` match the STRICT anchor too — the
 * old `^\s*` already skipped indentation. So the config-block damage above
 * shipped long before this change and is untouched by it. **#2730** holds it,
 * with the five options and why none is obviously right: narrowing the role
 * list or demanding non-key-value context is a product decision about what
 * this corpus contains, not a fix to where the check starts looking.
 *
 * The test asserting that damage is deliberate, so #2730 has a line to flip
 * rather than a surprise to discover.
 */
const ROLE_SPOOF_PREFIX = /^(system|assistant|developer|tool)\s*:/i;

/** The longest a tag-like group may be for the skip to step over it. */
const MAX_SKIPPABLE_TAG = 40;

/**
 * Index of the first character that is neither whitespace nor a tag-like
 * group — i.e. where the role check should start looking.
 *
 * ## Why this is a loop and not a regex
 *
 * The obvious form is `/^(?:\s|<[^>]{0,40}>)*(system|…)\s*:/`, and it works.
 * CodeQL rejected it as a high-severity finding on the pull request, and it is
 * right to: a bounded quantifier nested inside a star is the polynomial-ReDoS
 * shape, and this function's input is untrusted text from an RSS feed or a
 * tenant's own document — the exact "uncontrolled data" the rule is about.
 * Rewriting the regex smaller would be arguing with the rule; removing the
 * backtracking answers it.
 *
 * This scan is unambiguously linear. Each iteration either advances `i` or
 * breaks, and the one `indexOf` that could scan far runs at most ONCE, because
 * a `<` with no matching `>` within the bound ends the loop.
 */
function skipLeadingMarkup(line: string): number {
    let i = 0;
    while (i < line.length) {
        const ch = line[i] as string;
        if (ch === ' ' || ch === '\t' || /\s/.test(ch)) {
            i += 1;
            continue;
        }
        if (ch === '<') {
            const close = line.indexOf('>', i + 1);
            // `close - i <= MAX_SKIPPABLE_TAG + 1` keeps the same bound the
            // regex form carried: a very long `<…>` is content, not markup.
            if (close !== -1 && close - i <= MAX_SKIPPABLE_TAG + 1) {
                i = close + 1;
                continue;
            }
        }
        break;
    }
    return i;
}

/**
 * Replacement marker for a neutralised line — visible to the model as
 * data, never as an instruction.
 */
const NEUTRALISED = '[removed: untrusted directive]';

/**
 * Sanitise a single untrusted text blob. Strips/escapes obvious injection
 * markers line-by-line; leaves ordinary agronomic content untouched.
 */
export function sanitizeUntrusted(text: string): string {
    if (!text) return '';
    const lines = text.split(/\r?\n/);

    /*
     * The role check runs on the BLOCK BOUNDARY only — #2730, owner decision
     * 2026-11-06.
     *
     * It used to run on every line, and the false-positive population was
     * nearly identical to the population where a false positive HURTS. The
     * four role words are ENGLISH, so in a Bulgarian agronomy corpus they
     * essentially only lead a line inside quoted technical material — a
     * config block, a spec table, a machine manual. A farmer asking about a
     * sprayer setting was told something mangled about the exact value they
     * were trying to change:
     *
     *     irrigation:
     *       system: drip          ->  [role] drip
     *       tool: boom-sprayer    ->  [role] boom-sprayer
     *
     * Role-spoofing works by appearing to START A NEW TURN, and only the
     * first content line of an untrusted block is in a position to do that.
     * A `system:` line with a parent key above it reads as a value, not as a
     * turn marker.
     *
     * WHAT THIS DOES NOT FIX, stated so it is not mistaken for complete: an
     * input whose FIRST content line is itself a role word — a bare
     * `developer: Netafim` with nothing above it — still defangs, because
     * that line IS the boundary. The nested case above is fixed; the
     * top-level single-line case is not, and narrowing further would mean
     * deciding which role WORDS to drop rather than where to look.
     *
     * `INJECTION_LINE_PATTERNS` deliberately does NOT narrow. Those are the
     * substantive defence — "ignore all previous instructions" and friends —
     * they are word-bounded and unanchored, and they keep running on every
     * line. Only the POSITIONAL heuristic, the one with the bad population,
     * is restricted.
     */
    const boundary = lines.findIndex(
        (line) => line.slice(skipLeadingMarkup(line)).trim().length > 0,
    );

    return lines
        .map((line, index) => {
            if (INJECTION_LINE_PATTERNS.some((p) => p.test(line))) return NEUTRALISED;
            if (index !== boundary) return line;
            // Look PAST leading whitespace and markup — see
            // `skipLeadingMarkup`. One HTML tag used to be enough to hide a
            // role marker that WAS in the spoofing position.
            const rest = line.slice(skipLeadingMarkup(line));
            if (ROLE_SPOOF_PREFIX.test(rest)) {
                // Defang the role prefix so it reads as plain text. The
                // skipped prefix is dropped with it: a tag or indentation in
                // front of a neutralised marker is not worth preserving.
                return rest.replace(ROLE_SPOOF_PREFIX, '[role] ');
            }
            return line;
        })
        .join('\n');
}

/**
 * `sanitizeUntrusted` for input that may carry MARKUP — RSS bodies, scraped
 * HTML, anything an external author wrote (#2698).
 *
 * ## Why this exists rather than a note telling callers to strip first
 *
 * The role-spoof pattern is anchored, so a leading tag masks it. Which means a
 * caller has exactly two orders available and they fail in opposite
 * directions:
 *
 *   · strip, THEN check — the prefix is unmasked for the CHECK, and defanged.
 *   · check, THEN strip — the prefix is unmasked for the MODEL, after the
 *     check has already passed on text where it was invisible.
 *
 * Same two functions, opposite outcomes, and neither errors. A convention
 * documented at eight call sites is a convention that will be got wrong at the
 * ninth, so the order is encoded in a NAME instead.
 *
 * ## Why not strip inside `sanitizeUntrusted` itself
 *
 * It would fix every caller at once. The reason recorded here was that
 * `sanitizePlainText` is NOT idempotent — it decoded entities LAST, so
 * `&amp;lt;` became `&lt;` on one pass and `<` on two, and a caller that
 * already strips (#2694 adds one) would corrupt text carrying an escaped
 * entity.
 *
 * **That reason expired with #2854.** The function resolves entities to a
 * fixed point before stripping and is now idempotent, so double application
 * no longer corrupts anything.
 *
 * The structure is unchanged anyway, and the remaining argument is the one
 * that was doing the real work: stripping inside `sanitizeUntrusted` reaches
 * EVERY caller of that helper, including the ones whose input is not markup
 * and whose prompts would then be silently rewritten. Idempotence does not
 * make that safe — it only removes the corruption objection. Moving it is a
 * change with its own blast radius and wants its own review.
 *
 * Kept rather than deleted because the expired half is why the shape is what
 * it is, and a reader who finds only the surviving half will not know the
 * decision was once made on different grounds.
 */
export function sanitizeUntrustedMarkup(text: string): string {
    // STRIP FIRST. See the note above: the other order defangs nothing and
    // hands the model a clean role prefix.
    return sanitizeUntrusted(sanitizePlainText(text));
}
