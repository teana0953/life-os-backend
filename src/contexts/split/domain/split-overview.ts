import type { Balance } from "./balance";
import type { HistoryEntry } from "./split-history";

export interface SplitOverview {
  balances: Balance[];
  groupBalances: Balance[];
  history: { entries: HistoryEntry[]; nextCursor: string | null };
}

export interface SplitOverviewRepository {
  getOverview(userId: string, today: string, groupId?: string): Promise<SplitOverview>;
}
