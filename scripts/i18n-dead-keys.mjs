#!/usr/bin/env node
/**
 * Report i18n keys that no call site can reach — ADVISORY, never a gate
 * (#1534).
 *
 * ## What this exists for, and what the existing numbers do NOT say
 *
 * CI prints `missing=0 orphan=0 drift=0 untranslated=0` on every run. All four
 * range over *two JSON catalogues agreeing with each other*:
 * `scripts/i18n-diff.mjs:83` computes `orphan` as keys in bg absent from en and
 * never reads `src/` at all. So none of them is evidence that a key is
 * REACHABLE, and a reader who takes `orphan=0` as "no dead keys" has read a
 * correct number as the answer to a different question.
 *
 * ## Why this cannot be a ratchet, and the number that proves it
 *
 * At least one real key is reachable only through a runtime value:
 *
 *     // SmartDefaultsBanner.tsx:44,70
 *     const t = useTranslations('locations.smart');
 *     …   .map((r) => t(`sprayReason.${r.code}`, r.params))
 *
 * No static scan resolves `${r.code}`. A gate that failed on unreferenced keys
 * would demand the deletion of keys the app renders. So this reports THREE
 * numbers and refuses to collapse them:
 *
 *     referenced    a literal call site resolves to it
 *     undecidable   it sits under a prefix some call site builds dynamically
 *     unreferenced  neither — a CANDIDATE for review, not a verdict
 *
 * `unreferenced` is the only actionable set, and it is a candidate list. #1501
 * removed 50 keys this way and each one took three checks by hand.
 *
 * ## Resolution is by VARIABLE NAME, not by file
 *
 * Measured before writing this: 104 files bind more than one translator, one of
 * them nine. So "the namespace of this file" is not a thing, and a per-file
 * model would mis-attribute every call in those 104. Each binding
 *
 *     const <var> = [await] useTranslations|getTranslations('<ns>')
 *
 * maps a NAME to a namespace, and `<var>('key')` resolves against that name.
 * Measured too: 0 bindings take a non-literal namespace and 0 take none, so
 * every scope is resolvable — that is what makes this worth doing at all.
 *
 * Prefix composition falls out of the same mechanism rather than needing a
 * special case: `useTranslations('agStatus')` + `t('spray.parcelsDone')` is
 * `agStatus.spray.parcelsDone`, and a dotted namespace
 * (`useTranslations('ui.table')`) is just a longer prefix.
 *
 * ## Known limits, stated because an advisory tool that hides them is worse
 *
 *  - A translator passed as a prop or returned from a helper is not tracked.
 *    The full-literal sweep below is the backstop: any quoted string anywhere
 *    in `src/` that EXACTLY equals a full key path counts as referenced.
 *    `explainRefusal` (`lib/grain/uncertainty.ts:270`) takes its translator as
 *    a PARAMETER and builds `` `refusal.${code}` `` from it, so those keys
 *    resolve against whatever namespace the caller bound and are invisible
 *    here.
 *  - `translate(` is deliberately NOT matched. Most occurrences in this tree
 *    are CSS transforms (`translate(${x}px, ${y}px)`) inside style strings,
 *    and matching the name would file those as undecidable key prefixes.
 *  - Comments are blanked (line comments first — a `//` line containing `/*`
 *    otherwise opens a block that eats real code, #1497). A key mentioned only
 *    in a comment is dead, and counting the mention as a reference would hide
 *    it.
 *  - A local function genuinely named `t` that is not a translator would
 *    contribute false references. That direction is safe: it UNDER-reports
 *    dead keys.
 *
 * Every limit above pushes toward calling a dead key live. So `unreferenced` is
 * a floor, and the real dead set is at least this big.
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';

const REPO = process.cwd();
/**
 * The catalogue, however it is stored (#1813): one file per locale, or N
 * bundles under `messages/<locale>/`. Merged, because this script partitions
 * the WHOLE key population and a subset would report every unread bundle's
 * keys as dead.
 */
function cataloguePath(locale) {
    const single = join(REPO, `messages/${locale}.json`);
    return existsSync(single) ? single : join(REPO, 'messages', locale);
}

function readCatalogue(locale) {
    const single = join(REPO, `messages/${locale}.json`);
    if (existsSync(single)) return JSON.parse(readFileSync(single, 'utf-8'));
    const dir = join(REPO, 'messages', locale);
    const merged = {};
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
        Object.assign(merged, JSON.parse(readFileSync(join(dir, f), 'utf-8')));
    }
    return merged;
}
const ROOTS = ['src'];
const EXT = new Set(['.ts', '.tsx']);

/** Blank comments, keeping strings — a module specifier IS a string. */
function blankComments(src) {
    let out = '';
    let i = 0;
    const n = src.length;
    let mode = null;
    let quote = null;
    while (i < n) {
        const c = src[i];
        const d = i + 1 < n ? src[i + 1] : '';
        if (mode === null) {
            if (c === '/' && d === '/') { mode = 'line'; out += '  '; i += 2; continue; }
            if (c === '/' && d === '*') { mode = 'block'; out += '  '; i += 2; continue; }
            if (c === '"' || c === "'" || c === '`') { mode = 'str'; quote = c; out += c; i += 1; continue; }
            out += c; i += 1; continue;
        }
        if (mode === 'line') {
            if (c === '\n') { mode = null; out += '\n'; } else out += ' ';
            i += 1; continue;
        }
        if (mode === 'block') {
            if (c === '*' && d === '/') { mode = null; out += '  '; i += 2; continue; }
            out += c === '\n' ? '\n' : ' ';
            i += 1; continue;
        }
        // in a string
        out += c;
        if (c === '\\') { if (i + 1 < n) { out += src[i + 1]; i += 2; continue; } }
        else if (c === quote) { mode = null; quote = null; }
        i += 1;
    }
    return out;
}

function flatten(obj, prefix = '', acc = new Set()) {
    for (const [k, v] of Object.entries(obj)) {
        const path = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) flatten(v, path, acc);
        else acc.add(path);
    }
    return acc;
}

function walk(dir, out = []) {
    for (const e of readdirSync(dir)) {
        const full = join(dir, e);
        const st = statSync(full);
        if (st.isDirectory()) {
            if (e === 'node_modules' || e === 'generated') continue;
            walk(full, out);
        } else if (EXT.has(extname(e))) out.push(full);
    }
    return out;
}

const keys = flatten(readCatalogue('en'));
const files = ROOTS.flatMap((r) => walk(join(REPO, r)));

/**
 * Functions that TAKE a translator, derived from their parameter types.
 *
 * `weedLabel(t: WeedTranslator, value)` is called as `weedLabel(tWeeds, x)` —
 * the translator crosses a function boundary, so no `<var>(...)` pattern sees
 * it and the whole `weeds` namespace read as dead (15 of 15). Same for
 * `crops`, and the docblock above already named this limitation.
 *
 * The set is DERIVED from the `: SomethingTranslator` convention rather than
 * hand-listed, which is what makes it safe. A name list would have had to
 * include `t` as an argument generally — and `clearTimeout(t)`, `String(t)`,
 * `Date(t)` all match that shape with a `t` that is a timer handle, not a
 * translator. Marking a namespace undecidable on the strength of a
 * `clearTimeout` call is the same collision `translate(` has with CSS
 * transforms, and it would have shrunk the dead set for a bogus reason.
 *
 * 8 such types exist (`WeedTranslator`, `CropTranslator`, `CommodityTranslator`,
 * `AgTranslator`, `StatusTranslator`, `TaskEnumTranslator`, `FacetTranslator`,
 * `CelebrationTranslator`) across 16 parameter declarations.
 */
/**
 * Functions that RECEIVE a translator as a parameter.
 *
 * Handing `t` to a function takes its calls out of this scan's sight, so the
 * caller's namespace is marked undecidable rather than its unreached keys being
 * called dead. That treatment was already here; what was wrong was WHICH
 * functions it found.
 *
 * ## The blind spot, and why it was the dangerous direction
 *
 * The test was `/:\s*[A-Z]\w*Translator\b/`, which requires something BEFORE
 * the word — it matches `FooTranslator` and does NOT match a parameter typed
 * `Translator`. Nor did anything match
 * `ReturnType<typeof useTranslations>`. Between them those are the only two
 * shapes in this repo, so **7 of 9 takers were invisible**:
 *
 *     journal/filter-defs.ts        t: ReturnType<typeof useTranslations>
 *     planning/filter-defs.ts       t: ReturnType<typeof useTranslations>
 *     exchange/filter-defs.ts       t: Translator          (local alias)
 *     grain/{costs,yield,contracts}/filter-defs.ts   t: Translator
 *     org/audit/AuditLogTable.tsx   t: ReturnType<…>
 *     org/tenants/new/NewTenantForm.tsx, sharepoint/SharePointFilePicker.tsx
 *
 * The consequence is false POSITIVES — keys reported dead that the app renders.
 * `buildJournalFilters` calls `t('filter.type')`, `t('filter.status')` and
 * `t('filter.crop')` as plain literals, and all three were in the candidate
 * list; so were all four `planningEnums.status.*` reached by
 * `t(`status.${o.value}`)` one line further down.
 *
 * **That corrects a claim this detector has been making.** Its own report and
 * #1534's comments said every remaining limit "pushes toward calling a dead
 * key LIVE", naming a translator passed as a prop as an example — so the
 * unreferenced count was described as a floor. It is the opposite: an
 * untracked translator makes its calls INVISIBLE, which makes its keys look
 * DEAD. The candidate list is what somebody deletes from, so a false positive
 * there is the one error that destroys working copy.
 *
 * ## Matched by what the type MENTIONS, not how it is spelled
 *
 * A parameter is a translator if its type names `Translator`,
 * `useTranslations` or `getTranslations`. That covers both live shapes and a
 *
 * **There is NO leading `\b` on that alternation, and the first version of
 * this fix had one.** With it, `\bTranslator\b` matches a parameter typed
 * `Translator` and does NOT match `EnumTranslator` — no word boundary between
 * `m` and `T` — so widening the matcher silently DROPPED the `*Translator`
 * shape the old pattern was built for. Measured: `crops`, `weeds`, `taskEnums`
 * and `knowledge.filters` left the undecidable set and 61 keys became
 * candidates for deletion. The fix for a matcher written to the shape in front
 * of me was a matcher written to the shape in front of me.
 * third somebody writes next, which a list of spellings would not — this is
 * the fifth blind spot of exactly that kind in this one script. The count is
 * printed so a shape it still cannot see shows up as a number rather than as
 * silence.
 */
const TRANSLATOR_PARAM = /:\s*[^,)]*(?:Translator|useTranslations|getTranslations)\b/;
const TRANSLATOR_TAKERS = new Set();
for (const file of files) {
    const code = blankComments(readFileSync(file, 'utf8'));
    for (const m of code.matchAll(
        /(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/g,
    )) {
        if (TRANSLATOR_PARAM.test(m[2])) TRANSLATOR_TAKERS.add(m[1]);
    }
    // Arrow form too: `const buildX = (t: Translator) => …`. None today, and
    // the asymmetry is exactly how the shape above got missed.
    for (const m of code.matchAll(
        /const\s+(\w+)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*(?::[^=]+)?=>/g,
    )) {
        if (TRANSLATOR_PARAM.test(m[2])) TRANSLATOR_TAKERS.add(m[1]);
    }
}

const BIND = /const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:useTranslations|getTranslations)\(\s*['"]([^'"]+)['"]\s*\)/g;

/**
 * Bindings made by POSITION out of `Promise.all([...])`.
 *
 * `BIND` above requires an identifier on the left, and four page files bind a
 * translator through an array pattern instead:
 *
 *     // t/[tenantSlug]/(app)/evidence/page.tsx:26
 *     const [t, tc, ctx] = await Promise.all([
 *         getTranslations('evidence'),
 *         getTranslations('common'),
 *         getTenantCtx({ tenantSlug }),
 *     ]);
 *
 * 56 literal calls across those four files resolved to nothing, so every key
 * they reach was reported unreferenced — 21 of the 42 `evidence` candidates,
 * on the list whose purpose is to be deleted from. Found by reviewing
 * `evidence` by hand: the detector called `evidence.title` dead with
 * `t('title')` on line 40 of the page. Refs #1703.
 *
 * Commas are split at depth 0 so a call carrying its own arguments
 * (`getTenantCtx({ tenantSlug })`) stays one element and the positions do not
 * shift — getting that wrong would pair `tc` with the wrong namespace, which
 * is worse than not resolving it at all.
 */
/** `createTranslator({ messages })` — a ROOT translator, no namespace. */
const ROOT_BIND = /const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?createTranslator\(/g;

const PROMISE_ALL = /const\s*\[([^\]]*)\]\s*=\s*(?:await\s+)?Promise\.all\(\s*\[/g;
const FACTORY_ONLY = /^\s*(?:await\s+)?(?:useTranslations|getTranslations)\(\s*['"]([^'"]+)['"]\s*\)\s*$/;

/**
 * The static head of a template literal, substituting module-level consts.
 *
 * `` `${NS}.${code}` `` has NO static text before its first substitution, so
 * taking the head verbatim yields `''` and the prefix collapses to the bare
 * namespace. With `const NS = 'errors'` in scope it resolves to `errors.`,
 * which is the answer. Refs #1704.
 *
 * Stops at the first substitution it cannot resolve — everything after that is
 * genuinely unknown, and continuing would invent a prefix.
 */
function resolvedTemplateHead(body, consts) {
    let head = '';
    let i = 0;
    while (i < body.length) {
        const next = body.indexOf('${', i);
        if (next === -1) return head + body.slice(i);
        head += body.slice(i, next);
        const close = body.indexOf('}', next);
        if (close === -1) return head;
        const expr = body.slice(next + 2, close).trim();
        if (!consts.has(expr)) return head;
        head += consts.get(expr);
        i = close + 1;
    }
    return head;
}

/** Module-level `const NAME = 'literal'`, for the substitution above. */
function stringConsts(code) {
    const out = new Map();
    for (const m of code.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*['"]([^'"]+)['"]\s*;/g)) {
        out.set(m[1], m[2]);
    }
    return out;
}

function promiseAllBindings(code) {
    const out = [];
    for (const m of code.matchAll(PROMISE_ALL)) {
        // Walk to the `]` that closes the array, tracking nesting.
        const start = m.index + m[0].length;
        let depth = 0;
        let i = start;
        for (; i < code.length; i += 1) {
            const c = code[i];
            if (c === '[' || c === '(' || c === '{') depth += 1;
            else if (c === ']' && depth === 0) break;
            else if (c === ']' || c === ')' || c === '}') depth -= 1;
        }
        if (i >= code.length) continue; // unbalanced — resolve nothing

        const elements = [];
        let d = 0;
        let cur = '';
        for (const c of code.slice(start, i)) {
            if (c === '[' || c === '(' || c === '{') d += 1;
            else if (c === ']' || c === ')' || c === '}') d -= 1;
            if (c === ',' && d === 0) { elements.push(cur); cur = ''; continue; }
            cur += c;
        }
        elements.push(cur);

        m[1].split(',').map((n) => n.trim()).forEach((name, idx) => {
            // Skip a hole, a rest element or a nested pattern — anything whose
            // position is not a plain name.
            if (!/^[A-Za-z_$][\w$]*$/.test(name)) return;
            const f = elements[idx] ? elements[idx].match(FACTORY_ONLY) : null;
            if (f) out.push([name, f[1]]);
        });
    }
    return out;
}
const referenced = new Set();
const undecidablePrefixes = new Set();
const allStrings = new Set();
let literalCalls = 0;
let dynamicCalls = 0;
let wholeNamespaceDynamic = 0;
const rootUnresolved = [];

for (const file of files) {
    const code = blankComments(readFileSync(file, 'utf8'));

    // every quoted string, for the full-path backstop
    for (const m of code.matchAll(/['"]([A-Za-z][\w.]*)['"]/g)) allStrings.add(m[1]);

    // name -> SET of namespaces, not one. A variable can be bound more than
    // once in a file, in different component scopes:
    //
    //     // FarmTaskDetailClient.tsx:105 and :1060
    //     const t = useTranslations('tasks.detail');
    //     …
    //     const t = useTranslations('tasks.detail.links');
    //
    // A `Map<name, string>` keeps only the LAST binding, so all 87 `t(...)`
    // calls in that file resolved against `tasks.detail.links` and every real
    // `tasks.detail.*` key read as dead — 76 of them, the largest single
    // distortion this detector had.
    //
    // Resolving against EVERY namespace the name is bound to over-marks
    // `referenced`: a key is called live if any binding of that name could
    // reach it. That is the safe direction for a dead-key report — it
    // under-reports dead keys rather than proposing a live one for deletion —
    // and a regex cannot do real scope analysis.
    //
    // Measured: exactly 1 file of 315 rebinds a translator name, so the
    // over-marking is bounded to that file's namespaces.
    const vars = new Map();
    for (const m of code.matchAll(BIND)) {
        if (!vars.has(m[1])) vars.set(m[1], new Set());
        vars.get(m[1]).add(m[2]);
    }
    for (const [name, ns] of promiseAllBindings(code)) {
        if (!vars.has(name)) vars.set(name, new Set());
        vars.get(name).add(ns);
    }
    // ── A ROOT translator: `createTranslator({ messages })` ──────────────
    //
    // `lib/errors/localize.ts` is the only one, and it defeated resolution
    // twice over: `createTranslator` was not a binder, so no namespace was
    // ever associated with its `t`; and the key reaches `t(key)` as a
    // VARIABLE, built three statements earlier. All 9 `errors.*` keys were
    // reported dead the hour #1702 shipped them. Refs #1704.
    //
    // The namespace is the WHOLE catalogue, so the bare-identifier rule above
    // — mark the namespace undecidable — would mark all 5572 keys and the
    // report would decide nothing. Instead the prefixes come from the template
    // literals the FILE builds: the keys a root translator can reach are the
    // ones its own file constructs.
    for (const m of code.matchAll(ROOT_BIND)) {
        const esc = m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // Only when the key is actually computed. A root translator called
        // with a literal resolves like any other and needs none of this.
        const computed = new RegExp(`\\b${esc}(?:\\.(?:has|rich|raw|markup))?\\(\\s*[A-Za-z_$][\\w$.]*\\s*[,)]`);
        if (!computed.test(code)) continue;

        const consts = stringConsts(code);
        let resolvedAny = false;
        for (const t of code.matchAll(/`([^`]*)`/g)) {
            if (!t[1].includes('${')) continue;
            const head = resolvedTemplateHead(t[1], consts);
            const cut = head.lastIndexOf('.');
            if (cut === -1) continue;
            const prefix = head.slice(0, cut);
            // Accept a prefix only when the catalogue holds keys under it. A
            // mis-resolved head would otherwise widen the undecidable set
            // silently, which is the one failure that makes every number here
            // look fine while deciding nothing.
            let covers = false;
            for (const k of keys) {
                if (k.startsWith(`${prefix}.`)) { covers = true; break; }
            }
            if (!covers) continue;
            undecidablePrefixes.add(prefix);
            resolvedAny = true;
        }
        dynamicCalls += 1;
        if (!resolvedAny) {
            // A root translator with a computed key and no resolvable head
            // could reach anything. Say so rather than absorbing it.
            rootUnresolved.push(file.replace(`${REPO}/`, ''));
        }
    }

    if (vars.size === 0) continue;

    for (const [name, namespaces] of vars) {
      for (const ns of namespaces) {
        // Escape EVERY regex metacharacter, backslash included. The first
        // version escaped only `$` — CodeQL flagged it high-severity
        // ("Incomplete string escaping or encoding: this does not escape
        // backslash characters in the input") on #1564, and it was right about
        // the pattern even though a JS identifier cannot contain a backslash:
        // the binding name comes from a regex capture over source text, so the
        // safety argument rests on the OTHER pattern staying narrow rather
        // than on this line being correct. Same idiom the since-deleted
        // `optional-deps-do-not-gate-typecheck` guard used (#1392).
        const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // <var>('key') / <var>("key")
        for (const m of code.matchAll(new RegExp(`\\b${esc}\\(\\s*['"]([^'"]+)['"]`, 'g'))) {
            referenced.add(`${ns}.${m[1]}`);
            literalCalls += 1;
        }
        // <var>(`static.${dynamic}`) — only the STATIC prefix is undecidable.
        // Marking the whole namespace would bury 559 `ui.*` keys because one
        // call site builds one `ui.…` key dynamically; taking the literal head
        // of the template keeps the undecidable set to what is actually
        // unresolvable.
        for (const m of code.matchAll(new RegExp(`\\b${esc}\\(\\s*\`([^\`]*?)\\$\\{`, 'g'))) {
            const head = m[1];
            const cut = head.lastIndexOf('.');
            // `sprayReason.${code}` -> `<ns>.sprayReason`; `${code}` -> `<ns>`
            undecidablePrefixes.add(cut === -1 ? ns : `${ns}.${head.slice(0, cut)}`);
            dynamicCalls += 1;
        }
        // <taker>(<var>, …) — the translator crosses a function boundary, so
        // the key is built inside a helper this scan cannot follow. Resolved
        // PER FILE: `t` is bound to ~200 different namespaces across the tree,
        // so only the binding in THIS file can say which namespace a given
        // `weedLabel(t, …)` reaches.
        for (const taker of TRANSLATOR_TAKERS) {
            const te = taker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (new RegExp(`\\b${te}\\(\\s*${esc}\\s*[,)]`).test(code)) {
                undecidablePrefixes.add(ns);
                dynamicCalls += 1;
                wholeNamespaceDynamic += 1;
            }
        }
        // <var>(identifier) or <var>(obj.prop) — nothing static at all, so the
        // whole namespace is unresolvable. Kept separate from the template case
        // because it is a genuinely weaker position, and the counts should not
        // conflate them.
        //
        // The character class admits DOTS, and that is not cosmetic. Without
        // them the pattern stopped at the `.` and then required `,` or `)`,
        // so a member-expression key matched nothing:
        //
        //     // BackAffordance.tsx:123
        //     t.has(destination.label) ? t(destination.label) : destination.label
        //
        // `backNav` was reported 37 of 38 dead as a result — every key reached
        // through that line. Nine such call sites exist (`step.labelKey`,
        // `section.key`, `cls.destination.labelKey`, …), each silently costing
        // its namespace.
        //
        // Worth noting WHICH call sites these are: `t.has(k) ? t(k) : k` is the
        // correct way to call a possibly-missing key, so the most carefully
        // written sites were the ones most likely to be misreported.
        for (const _ of code.matchAll(new RegExp(`\\b${esc}\\(\\s*[A-Za-z_$][\\w$.]*\\s*[,)]`, 'g'))) {
            undecidablePrefixes.add(ns);
            dynamicCalls += 1;
            wholeNamespaceDynamic += 1;
        }
      }
    }


}

// ── Server-side emails use a DIFFERENT mechanism (#1534 follow-up) ──
//
// `translateFor(locale, key, params?)` (`lib/i18n/server-messages.ts:69`)
// takes the FULL key path as its second argument and never binds a namespace,
// so none of the `useTranslations` resolution above sees it. Measured when
// `notificationEmail` came back 99-of-106 unreferenced: nothing binds that
// namespace, because the email templates do not use a translator object at
// all.
//
// The literal form is already covered by the backstop below — a full key path
// in quotes is a full key path wherever it appears. The TEMPLATE form is not,
// and that was the false-positive class: 19 call sites build keys like
// `` `notificationEmail.taskAssigned.${key}` ``, whose static head is exactly
// the undecidable prefix the template logic above computes for a bound
// translator.
//
// Sibling helper `translate(` is NOT matched, on purpose: most occurrences
// here are CSS transforms in style strings, and the name collision would file
// those as key prefixes.
for (const file of files) {
    const code = blankComments(readFileSync(file, 'utf8'));
    for (const m of code.matchAll(/translateFor\(\s*[^,]+,\s*`([^`]*?)\$\{/g)) {
        const head = m[1];
        const cut = head.lastIndexOf('.');
        if (cut === -1) continue; // no dotted head: nothing resolvable to name
        undecidablePrefixes.add(head.slice(0, cut));
        dynamicCalls += 1;
    }
}

// Backstop: a full key path appearing as a quoted literal anywhere.
for (const k of keys) if (allStrings.has(k)) referenced.add(k);

const underUndecidable = (k) =>
    [...undecidablePrefixes].some((p) => k === p || k.startsWith(`${p}.`));

const live = [];
const undecided = [];
const dead = [];
for (const k of keys) {
    if (referenced.has(k)) live.push(k);
    else if (underUndecidable(k)) undecided.push(k);
    else dead.push(k);
}

// ── the three numbers, and the identity that makes them trustworthy ──
const total = keys.size;
if (live.length + undecided.length + dead.length !== total) {
    console.error(
        `[i18n-dead-keys] the partition does not cover the catalogue: ` +
            `${live.length} + ${undecided.length} + ${dead.length} != ${total}`,
    );
    process.exit(2);
}

const byNamespace = new Map();
for (const k of dead) {
    const ns = k.split('.')[0];
    byNamespace.set(ns, (byNamespace.get(ns) ?? 0) + 1);
}
const nsTotal = new Map();
for (const k of keys) {
    const ns = k.split('.')[0];
    nsTotal.set(ns, (nsTotal.get(ns) ?? 0) + 1);
}

// Machine-readable form, so a test can assert on the partition rather than
// parse this script's prose. Printed BEFORE the human report and nothing else,
// so `--json` output stays valid JSON.
if (process.argv.includes('--json')) {
    process.stdout.write(
        `${JSON.stringify(
            {
                total,
                referenced: live.length,
                undecidable: undecided.length,
                unreferenced: dead.length,
                filesScanned: files.length,
                literalCalls,
                dynamicCalls,
                wholeNamespaceDynamic,
                undecidablePrefixes: [...undecidablePrefixes].sort(),
                unreferencedKeys: dead.slice().sort(),
            },
            null,
            0,
        )}\n`,
    );
    process.exit(0);
}

console.log(`[i18n-dead-keys] catalogue: ${cataloguePath('en').replace(`${REPO}/`, '')}`);
console.log(`[i18n-dead-keys] files scanned: ${files.length}`);
console.log(
    `[i18n-dead-keys] literal call sites: ${literalCalls}  dynamic: ${dynamicCalls}` +
        ` (of which ${wholeNamespaceDynamic} pass a bare identifier, so their WHOLE namespace is unresolvable)`,
);
console.log(`[i18n-dead-keys] undecidable namespaces: ${[...undecidablePrefixes].sort().join(', ') || '(none)'}`);
console.log('');
console.log(`  referenced   ${String(live.length).padStart(5)}  a literal call site resolves to it`);
console.log(`  undecidable  ${String(undecided.length).padStart(5)}  under a dynamically-built prefix`);
console.log(`  unreferenced ${String(dead.length).padStart(5)}  CANDIDATE for review — not a verdict`);
console.log(`  ${''.padEnd(13)}${String(total).padStart(5)}  total (the three above sum to this)`);
console.log('');
console.log('  worst namespaces by unreferenced count:');
for (const [ns, n] of [...byNamespace.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
    console.log(`    ${ns.padEnd(16)} ${String(n).padStart(4)} of ${nsTotal.get(ns)}`);
}

if (process.argv.includes('--list')) {
    console.log('\n  unreferenced keys:');
    for (const k of dead.sort()) console.log(`    ${k}`);
}
