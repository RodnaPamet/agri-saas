/* TODO(swr-migration): this file has fetch-on-mount + setState
 * patterns flagged by react-hooks/set-state-in-effect. Each call site
 * carries an inline disable directive; collectively they should
 * migrate to useTenantSWR (Epic 69 shape) so the rule can lift. */

import { PaginationState } from "@tanstack/react-table";
import { useEffect, useState } from "react";

export function useTablePagination({
  pageSize,
  page,
  onPageChange,
}: {
  pageSize: number;
  page: number;
  onPageChange?: (page: number) => void;
}) {
  const [pagination, setPagination] = useState<PaginationState>({
    pageIndex: page,
    pageSize,
  });

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPagination((p) => ({
      ...p,
      pageIndex: page,
    }));
  }, [page]);

  useEffect(() => {
    onPageChange?.(pagination.pageIndex);
    // Listing `onPageChange` would report the unchanged page again each time the
    // caller re-renders with an inline callback.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reports a page change, not a new callback
  }, [pagination]);

  return { pagination, setPagination };
}
