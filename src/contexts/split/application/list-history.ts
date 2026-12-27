import { isValidDay } from "../domain/day";
import { InvalidSplitInput, SplitHistoryChanged } from "../domain/errors";
import type { HistoryCursor, HistoryEntry, HistoryWindow } from "../domain/split-history";
import { listExpenses, type ListExpensesDeps } from "./list-expenses";
import type { ListSettlementsDeps } from "./list-settlements";
import { verifyParticipation } from "./participation";

type HistoryDeps = ListExpensesDeps & ListSettlementsDeps;

interface HistoryInput {
  groupId?: string;
  limit?: number;
  cursor?: string;
}

function decodeCursor(value: string): HistoryCursor & { revision: number } {
  const [day, timestamp, type, id, revision, extra] = value.split("|");
  const createdAt = new Date(timestamp);
  if (
    !isValidDay(day) || !Number.isFinite(createdAt.getTime()) || createdAt.toISOString() !== timestamp ||
    !isValidDay(timestamp.slice(0, 10)) || (type !== "expense" && type !== "settlement") ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ||
    !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision)) || extra !== undefined
  ) throw new InvalidSplitInput("cursor is malformed");
  return { day, createdAt, type, id, revision: Number(revision) };
}

function newestFirst(a: HistoryEntry, b: HistoryEntry): number {
  if (a.data.day !== b.data.day) return a.data.day > b.data.day ? -1 : 1;
  const elapsed = b.data.createdAt.getTime() - a.data.createdAt.getTime();
  if (elapsed) return elapsed;
  if (a.type !== b.type) return a.type === "settlement" ? -1 : 1;
  return a.data.id === b.data.id ? 0 : a.data.id > b.data.id ? -1 : 1;
}

async function visibleRows(deps: HistoryDeps, caller: string, groupId: string | undefined, page: HistoryWindow): Promise<HistoryEntry[]> {
  if (groupId !== undefined) {
    const expenses = await listExpenses(deps, caller, { groupId, page });
    return expenses.map(data => ({ type: "expense", data }));
  }

  const [expenses, settlements] = await Promise.all([
    deps.expenses.listForUser(caller, { page }),
    deps.settlements.listForUser(caller, { page }),
  ]);
  const visible = await verifyParticipation(deps.groups, caller, { expenses, settlements });
  return [
    ...visible.expenses.map(data => ({ type: "expense" as const, data })),
    ...visible.settlements.map(data => ({ type: "settlement" as const, data })),
  ];
}

export async function listHistory(deps: HistoryDeps, userId: string, input: HistoryInput) {
  const requested = input.limit ?? 20;
  if (!Number.isInteger(requested) || requested < 1) throw new InvalidSplitInput("limit must be a positive integer");
  const limit = Math.min(requested, 100);
  // Neither source can contribute more than limit + 1 rows to the merged page and its lookahead.
  const before = input.cursor === undefined ? undefined : decodeCursor(input.cursor);
  const page = { limit: limit + 1, before };
  const readRevision = () => deps.expenses.countVisibleExpenseEdits(userId, input.groupId);
  const readRows = () => visibleRows(deps, userId.toLowerCase(), input.groupId, page);
  let revision = before?.revision ?? await readRevision();
  let rows = await readRows();
  const after = await readRevision();
  if (after !== revision) {
    if (before) throw new SplitHistoryChanged("history changed");
    // A share edit during enrichment can drop the lookahead row. Only the first page can restart here.
    revision = after;
    rows = await readRows();
    if (await readRevision() !== revision) throw new SplitHistoryChanged("history changed");
  }
  const entries = rows.sort(newestFirst).slice(0, limit);
  const last = entries[entries.length - 1];
  const nextCursor = rows.length > limit ? [last.data.day, last.data.createdAt.toISOString(), last.type, last.data.id, revision].join("|") : null;
  return { entries, nextCursor };
}
