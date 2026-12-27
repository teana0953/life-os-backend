import { desc, sql } from "drizzle-orm";
import type { splitExpense, splitSettlement } from "../../../shared/db/schema";
import type { HistoryCursor, HistoryEntry } from "../domain/split-history";

export function historyWindow(table: typeof splitExpense | typeof splitSettlement, type: HistoryEntry["type"], before?: HistoryCursor) {
  // Legacy rows can have microseconds. The comparison, ordering and Date cursor must all use milliseconds.
  const createdAt = sql`date_trunc('milliseconds', ${table.createdAt})`;
  const condition = before && sql`(${table.day}, ${createdAt}, ${type}::text collate "C", ${table.id})
    < (${before.day}::date, ${before.createdAt.toISOString()}::timestamptz, ${before.type}::text, ${before.id}::uuid)`;
  return { condition, order: [desc(table.day), desc(createdAt), desc(table.id)] };
}
