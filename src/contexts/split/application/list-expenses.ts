import type { ExpenseGroupRepository } from "../domain/expense-group-repository";
import type { SplitExpense } from "../domain/split-expense";
import type { SplitExpenseRepository } from "../domain/split-expense-repository";
import type { SplitListFilter } from "../domain/split-history";
import { checkListFilter, verifyParticipation } from "./participation";

export interface ListExpensesDeps {
  expenses: SplitExpenseRepository;
  groups: ExpenseGroupRepository;
}

export async function listExpenses(deps: ListExpensesDeps, callerUserId: string, filter: SplitListFilter): Promise<SplitExpense[]> {
  const caller = callerUserId.toLowerCase();

  const checked = await checkListFilter(deps.groups, caller, filter);
  const expenses = await deps.expenses.listForUser(caller, filter);
  const visible = await verifyParticipation(deps.groups, caller, { expenses }, checked);
  return visible.expenses;
}
