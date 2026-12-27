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

export const HISTORY_PAGE_SIZE = 20;

function newestFirst(a: HistoryEntry, b: HistoryEntry): number {
  if (a.data.day !== b.data.day) return a.data.day > b.data.day ? -1 : 1;
  const elapsed = b.data.createdAt.getTime() - a.data.createdAt.getTime();
  if (elapsed) return elapsed;
  if (a.type !== b.type) return a.type === "settlement" ? -1 : 1;
  return a.data.id === b.data.id ? 0 : a.data.id > b.data.id ? -1 : 1;
}

export function historyPage(rows: HistoryEntry[], revision: number, limit: number = HISTORY_PAGE_SIZE) {
  const entries = rows.sort(newestFirst).slice(0, limit);
  const last = entries[entries.length - 1];
  const nextCursor = rows.length > limit ? [last.data.day, last.data.createdAt.toISOString(), last.type, last.data.id, revision].join("|") : null;
  return { entries, nextCursor };
}
