'use client';

/**
 * Epic 51 — theme provider & `useTheme()` hook.
 *
 * Thin client-side layer that flips `html[data-theme]` between `"dark"` (the
 * default) and `"light"`, persisting the user's choice in localStorage. Dark
 * until the person chooses otherwise — the system `prefers-color-scheme` is
 * NOT read (owner, 2026-12-08; it was, for a first visit, until then).
 *
 * The actual colour values live in `src/styles/tokens.css`. This file only
 * decides *which palette* is active; every token-driven component gets the
 * switch for free.
 *
 * The provider must mount inside the root layout (client-side); it does not
 * render anything and has no performance cost on SSR. Reading `useTheme()`
 * before the provider mounts returns `"dark"` (the baseline) — consistent
 * with SSR snapshots.
 */

import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import { THEME_COOKIE, THEME_COOKIE_MAX_AGE } from '@/lib/theme/theme-cookie';

export type Theme = 'dark' | 'light' | 'sunlight';

/**
 * Cycle order for the toggle: dark → light → sunlight → dark. "sunlight" is
 * the high-contrast outdoor palette (readable in bright field light); it sits
 * after light so the two daytime palettes are adjacent.
 */
export const THEME_CYCLE: readonly Theme[] = ['dark', 'light', 'sunlight'];

function isTheme(value: unknown): value is Theme {
    return value === 'dark' || value === 'light' || value === 'sunlight';
}

export interface ThemeContextValue {
    theme: Theme;
    setTheme: (next: Theme) => void;
    toggle: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

const STORAGE_KEY = 'inflect:theme';

/**
 * P2.4 — the cookie is what the SERVER reads to seed `data-theme`, so it has
 * to be written on every change. localStorage stays as well: it is the
 * existing users' stored choice and dropping it would reset everyone.
 */
function persistThemeCookie(theme: Theme): void {
    try {
        document.cookie =
            `${THEME_COOKIE}=${encodeURIComponent(theme)};path=/;max-age=${THEME_COOKIE_MAX_AGE};samesite=lax`;
    } catch {
        // A cookie write can throw in sandboxed contexts. Losing it costs one
        // flash on the next load, which is strictly better than throwing here.
    }
}

/**
 * The theme already on the document, as put there by the server's cookie seed
 * or by the pre-paint script.
 *
 * Reading the DOM rather than recomputing is the point: by the time this runs
 * the correct theme is ALREADY applied, and recomputing risks disagreeing with
 * it — which is the flash this PR removes, reintroduced one layer up.
 */
function themeOnDocument(): Theme | null {
    if (typeof document === 'undefined') return null;
    const el = document.documentElement;
    if (el.getAttribute(CONTRAST_ATTR) === 'high') return 'sunlight';
    const attr = el.getAttribute(ATTR);
    return attr === 'light' || attr === 'dark' ? attr : null;
}
const ATTR = 'data-theme';

function readInitialTheme(): Theme {
    if (typeof window === 'undefined') return 'dark';
    try {
        const stored = window.localStorage.getItem(STORAGE_KEY);
        if (isTheme(stored)) return stored;
    } catch {
        // localStorage may throw in private / sandboxed contexts — ignore.
    }
    // Dark unless chosen (owner, 2026-12-08): the phone's setting is not read.
    return 'dark';
}

const CONTRAST_ATTR = 'data-contrast';

/**
 * `setAttribute` only when the value actually changes.
 *
 * P2.4, measured: `setAttribute` queues a mutation and invalidates style even
 * when the new value equals the old one. Since the server now seeds these
 * attributes, the common path is re-writing exactly what is already there —
 * once from the pre-paint script and again from the hydration effect below.
 * The second of those lands AFTER the first paint (measured at t=8099 against
 * an FCP of 3728 under 4x CPU throttle in
 * `tests/e2e/theme-first-paint.spec.ts`), which is precisely the shape of the
 * flash this work removes. It was invisible only because the value happened to
 * match.
 *
 * Guarding here rather than at the two call sites because this is the one
 * function every theme change goes through, `setTheme` included — re-picking
 * the theme you already have should also be a no-op.
 *
 * `removeAttribute` needs no guard: it is already a no-op when absent.
 */
function setThemeAttr(el: HTMLElement, name: string, value: string | null) {
    if (value === null) {
        el.removeAttribute(name);
    } else if (el.getAttribute(name) !== value) {
        el.setAttribute(name, value);
    }
}

function applyTheme(theme: Theme) {
    if (typeof document === 'undefined') return;
    const el = document.documentElement;
    if (theme === 'sunlight') {
        // Sunlight is the light palette plus a high-contrast overlay — set
        // both attributes so it inherits every light token and only the
        // contrast overrides apply on top (see tokens.css [data-contrast]).
        setThemeAttr(el, ATTR, 'light');
        setThemeAttr(el, CONTRAST_ATTR, 'high');
    } else {
        setThemeAttr(el, ATTR, theme);
        setThemeAttr(el, CONTRAST_ATTR, null);
    }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
    // Start in dark (the SSR default) and rehydrate on mount to avoid a
    // hydration mismatch when the stored theme differs from the SSR snapshot.
    const [theme, setThemeState] = useState<Theme>('dark');
    const hasHydrated = useRef(false);

    useEffect(() => {
        if (hasHydrated.current) return;
        hasHydrated.current = true;
        // Prefer what is already painted. `readInitialTheme()` remains the
        // fallback for the case where neither the server nor the pre-paint
        // script managed to set an attribute.
        const next = themeOnDocument() ?? readInitialTheme();
        setThemeState(next);
        applyTheme(next);
        // Writing the cookie here too makes an existing user with a
        // localStorage choice but no cookie server-correct from their next
        // request, without them having to touch the toggle.
        persistThemeCookie(next);
    }, []);

    const setTheme = useCallback((next: Theme) => {
        setThemeState(next);
        applyTheme(next);
        persistThemeCookie(next);
        try {
            window.localStorage.setItem(STORAGE_KEY, next);
        } catch {
            // ignore — non-persisting is acceptable
        }
    }, []);

    const toggle = useCallback(() => {
        const idx = THEME_CYCLE.indexOf(theme);
        const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
        setTheme(next);
    }, [theme, setTheme]);

    const value = useMemo(
        () => ({ theme, setTheme, toggle }),
        [theme, setTheme, toggle],
    );

    return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

/**
 * Access the current theme and practices. Safe to call outside a provider —
 * returns a no-op `setTheme` / `toggle` plus the SSR-safe default, so feature
 * flags can render a toggle without forcing the provider everywhere.
 */
export function useTheme(): ThemeContextValue {
    const ctx = useContext(ThemeContext);
    if (ctx) return ctx;
    return {
        theme: 'dark',
        setTheme: () => {},
        toggle: () => {},
    };
}
