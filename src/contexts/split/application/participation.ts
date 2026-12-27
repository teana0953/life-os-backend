import { GroupNotFound, InvalidSplitInput } from "../domain/errors";
import type { ExpenseGroupRepository } from "../domain/expense-group-repository";
import type { Settlement } from "../domain/settlement";
import type { SplitExpense } from "../domain/split-expense";
import type { SplitListFilter } from "../domain/split-history";
import { participatesInSettlement } from "./settlement-participation";

export async function isParticipant(groups: ExpenseGroupRepository, expense: SplitExpense, userId: string): Promise<boolean> {
  const id = userId.toLowerCase();
  if (participatesInExpense(expense, id, EMPTY_GROUP_IDS)) return true;
  if (expense.groupId) {
    const members = await groups.membersAmong(expense.groupId, [id]);
    return members.has(id);
  }
  return false;
}

const EMPTY_GROUP_IDS: ReadonlySet<string> = new Set();

export function participatesInExpense(expense: SplitExpense, userId: string, callerGroupIds: ReadonlySet<string>): boolean {
  const id = userId.toLowerCase();
  if (expense.payerUserId === id) return true;
  if (expense.shares.some((share) => share.userId === id)) return true;
  return expense.groupId !== null && callerGroupIds.has(expense.groupId.toLowerCase());
}

export async function checkListFilter(
  groups: ExpenseGroupRepository,
  caller: string,
  { groupId, withUserId }: SplitListFilter,
): Promise<ReadonlySet<string>> {
  if (groupId === undefined) return EMPTY_GROUP_IDS;
  if (withUserId !== undefined) throw new InvalidSplitInput("group_id and with cannot both be given");
  const members = await groups.membersAmong(groupId, [caller]);
  if (!members.has(caller)) throw new GroupNotFound();
  return new Set([groupId.toLowerCase()]);
}

// Recheck the repository's visibility filter before returning any row, sharing one lookup across both lists.
export async function verifyParticipation(
  groups: ExpenseGroupRepository,
  caller: string,
  { expenses = [], settlements = [] }: { expenses?: SplitExpense[]; settlements?: Settlement[] },
  checked: ReadonlySet<string> = EMPTY_GROUP_IDS,
) {
  const unresolved = new Set<string>();
  for (const row of expenses) {
    if (row.groupId && !participatesInExpense(row, caller, checked)) unresolved.add(row.groupId.toLowerCase());
  }
  for (const row of settlements) {
    if (row.groupId && !participatesInSettlement(row, caller, checked)) unresolved.add(row.groupId.toLowerCase());
  }
  const memberships = unresolved.size
    ? new Set([...checked, ...await groups.memberGroupIdsAmong(caller, [...unresolved])])
    : checked;
  return {
    expenses: expenses.filter(row => {
      if (participatesInExpense(row, caller, memberships)) return true;
      console.error("listExpenses: dropped a row the caller does not participate in", { expenseId: row.id, callerUserId: caller });
      return false;
    }),
    settlements: settlements.filter(row => {
      if (participatesInSettlement(row, caller, memberships)) return true;
      console.error("listSettlements: dropped a row the caller does not participate in", { settlementId: row.id, callerUserId: caller });
      return false;
    }),
  };
}
