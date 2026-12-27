import { and, eq, sql } from "drizzle-orm";
import type { Db } from "../../../shared/db/client";
import { expenseGroupMember } from "../../../shared/db/schema";
import { GroupNotFound } from "../domain/errors";
import { historyPage } from "../domain/split-history";
import type { SplitOverview, SplitOverviewRepository } from "../domain/split-overview";
import { DrizzleBalanceRepository, rowsToBalances } from "./drizzle-balance-repository";
import { visibleExpenseEditsQuery } from "./drizzle-split-expense-repository";
import { mapOverviewHistory, overviewHistoryQueries } from "./overview-history";

export class DrizzleSplitOverviewRepository implements SplitOverviewRepository {
  constructor(private readonly getDb: () => Db) {}

  async getOverview(userId: string, today: string, groupId?: string): Promise<SplitOverview> {
    const db = this.getDb();
    const me = userId.toLowerCase();
    const balances = new DrizzleBalanceRepository(() => db);
    const groupQueries = groupId === undefined ? [] as const : [
      db.select({ id: expenseGroupMember.groupId }).from(expenseGroupMember)
        .where(and(eq(expenseGroupMember.userId, me), eq(expenseGroupMember.groupId, groupId))),
      balances.groupNetQuery(groupId, me),
    ] as const;

    // Neon batches default to READ COMMITTED, which takes a new snapshot for each statement.
    const [, net, progress, [revision], expenseRows, settlementRows, member, groupNet] = await db.batch([
      db.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`),
      balances.personalNetQuery(me),
      balances.scheduleProgressQuery(me, today),
      visibleExpenseEditsQuery(db, me, groupId),
      ...overviewHistoryQueries(db, me, groupId),
      ...groupQueries,
    ]);
    if (groupId !== undefined && !member?.length) throw new GroupNotFound();
    const { expenses, settlements } = mapOverviewHistory([expenseRows, settlementRows]);
    return {
      balances: rowsToBalances(net.rows, progress.rows),
      groupBalances: groupNet ? rowsToBalances(groupNet.rows) : [],
      history: historyPage([
        ...expenses.map(data => ({ type: "expense" as const, data })),
        ...settlements.map(data => ({ type: "settlement" as const, data })),
      ], revision.edits),
    };
  }
}
