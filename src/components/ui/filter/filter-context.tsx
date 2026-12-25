"use client";

/**
 * Filter Context — React context for sharing filter state between
 * the filter bar and DataTable integration.
 *
 * This enables any component in the tree (filter pills, table headers,
 * clear buttons) to read and write filter state without prop drilling.
 *
 * Usage:
 *   // In your page component:
 *   const filterCtx = useFilterContext(practiceFilterDefs, { syncUrl: true });
 *
 *   <FilterProvider value={filterCtx}>
 *     <FilterBar />
 *     <DataTable ... />
 *   </FilterProvider>
 *
 *   // In any child:
 *   const { state, setFilter, clearAll } = useFilters();
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type { FilterDef } from "./filter-definitions";
import {
  addFilterValue,
  clearAllFilters,
  countActiveFilterKeys,
  type FilterState,
  hasActiveFilters as checkHasActive,
  parseUrlToFilterState,
  removeFilter,
  removeFilterValue,
  setFilterValue,
  toggleFilterValue,
  type FilterUrlConfig,
} from "./filter-state";

// ── Context Value ───────────────────────────────────────────────────

export interface FilterContextValue {
  /** Current filter state. */
  state: FilterState;
  /** All filter definitions. */
  filters: FilterDef[];
  /** All managed filter keys. */
  filterKeys: string[];
  /** Set a single value for a key (replaces). */
  set: (key: string, value: string) => void;
  /** Add a value to a key (preserves existing). */
  add: (key: string, value: string | string[]) => void;
  /** Remove a specific value from a key. */
  remove: (key: string, value: string) => void;
  /** Remove all values for a key. */
  removeAll: (key: string) => void;
  /** Toggle a value (add/remove). */
  toggle: (key: string, value: string) => void;
  /** Clear all filters. */
  clearAll: () => void;
  /** Whether any filters are active. */
  hasActive: boolean;
  /** Number of active filter keys. */
  activeCount: number;
  /** The current search query (separate from filter state). */
  search: string;
  /** Update the search query. */
  setSearch: (q: string) => void;
}

const FilterCtx = createContext<FilterContextValue | null>(null);

// ── Provider ────────────────────────────────────────────────────────

export function FilterProvider({
  value,
  children,
}: {
  value: FilterContextValue;
  children: ReactNode;
}) {
  return <FilterCtx.Provider value={value}>{children}</FilterCtx.Provider>;
}

// ── Consumer Hook ───────────────────────────────────────────────────

/**
 * Access the nearest FilterProvider's value.
 * Throws if used outside a FilterProvider.
 */
export function useFilters(): FilterContextValue {
  const ctx = useContext(FilterCtx);
  if (!ctx) {
    throw new Error("useFilters must be used within a <FilterProvider>");
  }
  return ctx;
}

// ── Factory Hook ────────────────────────────────────────────────────

export interface UseFilterContextOptions {
  /** Sync filter state to URL search params. Default: true. */
  syncUrl?: boolean;
  /** URL serialization config. */
  urlConfig?: FilterUrlConfig;
  /** Initial filter state (overrides URL). */
  initialState?: FilterState;
  /** Server-provided filters for SSR hydration. */
  serverFilters?: Record<string, string>;
}

/**
 * Create a FilterContextValue from filter definitions.
 *
 * This is the primary hook for page-level filter setup. It manages state,
 * URL synchronization, and provides all mutation callbacks.
 *
 * Usage:
 *   const filterCtx = useFilterContext(myFilterDefs.filters, myFilterDefs.filterKeys);
 */
export function useFilterContext(
  filters: FilterDef[],
  filterKeys: string[],
  options: UseFilterContextOptions = {},
): FilterContextValue {
  const { syncUrl = true, urlConfig = {}, initialState, serverFilters } = options;

  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();

  // The address this list opened with. While it renders for the first time the
  // address bar can still show the page being left, whose own `status` or `q`
  // is not ours, so then the answer comes from Next.
  const [firstAddress] = useState(() => {
    if (typeof window === "undefined") return "";
    if (window.location.pathname === pathname) return window.location.search;
    return `?${searchParams ?? ""}`;
  });

  // ── Initialize state ──
  const [state, setState] = useState<FilterState>(() => {
    if (initialState) return initialState;
    if (typeof window === "undefined" && serverFilters) {
      // SSR: parse server-provided flat filters
      const result: FilterState = {};
      const sep = urlConfig.separator ?? ",";
      for (const key of filterKeys) {
        const v = serverFilters[key];
        if (v) result[key] = v.split(sep).filter(Boolean);
      }
      return result;
    }
    if (typeof window !== "undefined") {
      return parseUrlToFilterState(firstAddress, filterKeys, urlConfig);
    }
    return {};
  });

  const [search, setSearchRaw] = useState<string>(() => {
    if (typeof window === "undefined") return serverFilters?.q ?? "";
    return new URLSearchParams(firstAddress).get("q") ?? "";
  });

  const stateRef = useRef(state);
  const searchRef = useRef(search);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    searchRef.current = search;
  }, [search]);

  // ── URL sync ──
  const pushToUrl = useCallback(
    (nextState: FilterState, nextSearch?: string) => {
      if (!syncUrl || typeof window === "undefined") return;
      const params = new URLSearchParams(window.location.search);

      // Remove cursor on filter change
      params.delete("cursor");

      // Sync filter state
      const prefix = urlConfig.prefix ?? "";
      for (const key of filterKeys) {
        params.delete(`${prefix}${key}`);
      }
      const sep = urlConfig.separator ?? ",";
      for (const [key, values] of Object.entries(nextState)) {
        if (values.length > 0) {
          params.set(`${prefix}${key}`, values.join(sep));
        }
      }

      // Sync search
      const q = nextSearch ?? searchRef.current;
      if (q) {
        params.set("q", q);
      } else {
        params.delete("q");
      }

      const qs = params.toString();
      router.replace(`${pathname}${qs ? `?${qs}` : ""}`, { scroll: false });
    },
    [syncUrl, router, pathname, filterKeys, urlConfig],
  );

  // ── Mutations ──
  const set = useCallback(
    (key: string, value: string) => {
      const next = setFilterValue(stateRef.current, key, value);
      stateRef.current = next;
      setState(next);
      pushToUrl(next);
    },
    [pushToUrl],
  );

  const add = useCallback(
    (key: string, value: string | string[]) => {
      const next = addFilterValue(stateRef.current, key, value);
      stateRef.current = next;
      setState(next);
      pushToUrl(next);
    },
    [pushToUrl],
  );

  const remove = useCallback(
    (key: string, value: string) => {
      const next = removeFilterValue(stateRef.current, key, value);
      stateRef.current = next;
      setState(next);
      pushToUrl(next);
    },
    [pushToUrl],
  );

  const removeAllForKey = useCallback(
    (key: string) => {
      const next = removeFilter(stateRef.current, key);
      stateRef.current = next;
      setState(next);
      pushToUrl(next);
    },
    [pushToUrl],
  );

  const toggle = useCallback(
    (key: string, value: string) => {
      const next = toggleFilterValue(stateRef.current, key, value);
      stateRef.current = next;
      setState(next);
      pushToUrl(next);
    },
    [pushToUrl],
  );

  const clearAll = useCallback(() => {
    const next = clearAllFilters();
    stateRef.current = next;
    setState(next);
    setSearchRaw("");
    searchRef.current = "";
    pushToUrl(next, "");
  }, [pushToUrl]);

  const setSearch = useCallback(
    (q: string) => {
      // AN UNCHANGED SEARCH WRITES NOTHING (#1076, #1700). The filter
      // dropdown forwards its search on MOUNT, and the toolbar debounces that
      // by 250ms — so every list page called `router.replace` on its own URL
      // a quarter-second after load. A row's double-click inside that window
      // started `router.push(detail)` and the late replace superseded it: the
      // navigation was lost with no error, which is the row double-click flake
      // the E2E router probe finally caught in the act (+82ms replace before
      // the push on a pass; the push first on every failure).
      if (q === searchRef.current) return;
      setSearchRaw(q);
      searchRef.current = q;
      pushToUrl(stateRef.current, q);
    },
    [pushToUrl],
  );

  // ── Address → filters ──
  const seenAddress = useRef(firstAddress);

  const readUrl = useCallback(() => {
    seenAddress.current = window.location.search;
    const params = new URLSearchParams(window.location.search);
    const q = params.get("q") ?? "";
    if (q !== searchRef.current) {
      searchRef.current = q;
      setSearchRaw(q);
    }

    // Compared as it is written in the address, so that our own write landing,
    // or another part of the address changing, never replaces the filters. A
    // value that contains the separator would come back as two values.
    const sep = urlConfig.separator ?? ",";
    const prefix = urlConfig.prefix ?? "";
    const isCurrent = filterKeys.every(
      (key) =>
        (params.get(`${prefix}${key}`) ?? "") === (stateRef.current[key] ?? []).join(sep),
    );
    if (!isCurrent) {
      const next = parseUrlToFilterState(params, filterKeys, urlConfig);
      stateRef.current = next;
      setState(next);
    }
  }, [filterKeys, urlConfig]);

  // Back and Forward: the browser has already moved the address.
  useEffect(() => {
    if (!syncUrl) return;
    window.addEventListener("popstate", readUrl);
    return () => window.removeEventListener("popstate", readUrl);
  }, [syncUrl, readUrl]);

  // Any other navigation, such as a link to this list while it is open (#3903).
  //
  // The filters are read again only when the address CHANGES. While a write of
  // ours is on its way the address is behind the filters but does not move, and
  // a newer navigation replaces an older one, so an old write cannot land over
  // a newer choice.
  //
  // A layout effect, because it runs in the same commit that changed the
  // address. After a paint, a click could already have changed the filters.
  useLayoutEffect(() => {
    if (syncUrl && window.location.search !== seenAddress.current) readUrl();
  }, [syncUrl, searchParams, readUrl]);

  // ── Derived ──
  const hasActive = useMemo(() => checkHasActive(state) || search.length > 0, [state, search]);
  const activeCount = useMemo(() => countActiveFilterKeys(state) + (search ? 1 : 0), [state, search]);

  return useMemo(
    () => ({
      state,
      filters,
      filterKeys,
      set,
      add,
      remove,
      removeAll: removeAllForKey,
      toggle,
      clearAll,
      hasActive,
      activeCount,
      search,
      setSearch,
    }),
    [state, filters, filterKeys, set, add, remove, removeAllForKey, toggle, clearAll, hasActive, activeCount, search, setSearch],
  );
}
