import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { BatchResponse } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../../../shared/db/client";
import { financeTransaction, splitExpense, splitSettlement, splitShare, users } from "../../../shared/db/schema";
import { splitDisplayName } from "../domain/display-name";
import type { SplitExpense } from "../domain/split-expense";
import { HISTORY_PAGE_SIZE } from "../domain/split-history";
import { settlementWithNames, visibleSettlements } from "./drizzle-settlement-repository";
import { expenseWithShares, toShare, visibleExpenses } from "./drizzle-split-expense-repository";
import { historyWindow } from "./history-window";

export function overviewHistoryQueries(db: Db, userId: string, groupId?: string) {
  const payer = alias(users, "payer");
  const holder = alias(users, "holder");
  const sender = alias(users, "sender");
  const recipient = alias(users, "recipient");
  const limit = HISTORY_PAGE_SIZE + 1;

  // Limit expenses before joining their shares so a page boundary never splits an expense.
  const ids = db.select({ id: splitExpense.id }).from(splitExpense)
    .where(visibleExpenses(db, userId, groupId))
    .orderBy(...historyWindow(splitExpense, "expense").order)
    .limit(limit);
  const expenses = db.select({
    expense: splitExpense,
    payerName: payer.displayName,
    payerEmail: payer.email,
    share: splitShare,
    holderName: holder.displayName,
    holderEmail: holder.email,
    periods: sql<number>`count(${financeTransaction.id})::int`,
    perPeriodAmount: sql<number | null>`max(${financeTransaction.amount})::int`,
  }).from(splitExpense)
    .innerJoin(payer, eq(payer.id, splitExpense.payerUserId))
    .leftJoin(splitShare, eq(splitShare.expenseId, splitExpense.id))
    .leftJoin(holder, eq(holder.id, splitShare.userId))
    .leftJoin(financeTransaction, and(
      eq(financeTransaction.splitExpenseId, splitExpense.id),
      eq(financeTransaction.userId, splitShare.userId),
      isNotNull(financeTransaction.installmentNo),
    ))
    .where(inArray(splitExpense.id, ids))
    .groupBy(splitExpense.id, splitShare.id, payer.id, holder.id);

  const settlements = db.select({
    settlement: splitSettlement,
    fromName: sender.displayName,
    fromEmail: sender.email,
    toName: recipient.displayName,
    toEmail: recipient.email,
  }).from(splitSettlement)
    .innerJoin(sender, eq(sender.id, splitSettlement.fromUserId))
    .innerJoin(recipient, eq(recipient.id, splitSettlement.toUserId))
    .where(groupId === undefined ? visibleSettlements(db, userId) : sql`false`)
    .orderBy(...historyWindow(splitSettlement, "settlement").order)
    .limit(limit);

  return [expenses, settlements] as const;
}

export function mapOverviewHistory([expenseRows, settlementRows]: BatchResponse<ReturnType<typeof overviewHistoryQueries>>) {
  const expenses = new Map<string, SplitExpense>();
  for (const row of expenseRows) {
    const { expense, share } = row;
    let entry = expenses.get(expense.id);
    if (!entry) {
      entry = expenseWithShares(expense, splitDisplayName(row.payerName, row.payerEmail), []);
      expenses.set(expense.id, entry);
    }
    if (share && row.holderEmail !== null) {
      const schedule = row.perPeriodAmount === null ? undefined : { periods: row.periods, perPeriodAmount: row.perPeriodAmount };
      entry.shares.push(toShare(share, splitDisplayName(row.holderName, row.holderEmail), schedule));
    }
  }
  const settlements = settlementRows.map(({ settlement, fromName, fromEmail, toName, toEmail }) =>
    settlementWithNames(settlement, splitDisplayName(fromName, fromEmail), splitDisplayName(toName, toEmail)),
  );
  return { expenses: [...expenses.values()], settlements };
}
