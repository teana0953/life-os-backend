import type { Settlement } from "./settlement";
import type { SplitExpense } from "./split-expense";

export type HistoryEntry = { type: "expense"; data: SplitExpense } | { type: "settlement"; data: Settlement };

export interface HistoryCursor {
  day: string;
  createdAt: Date;
  type: HistoryEntry["type"];
  id: string;
}

export interface HistoryWindow {
  limit: number;
  before?: HistoryCursor;
}

/** Group and groupless pair filters are mutually exclusive. Omitting both lists all visible rows. */
export interface SplitListFilter {
  groupId?: string;
  withUserId?: string;
  page?: HistoryWindow;
}
