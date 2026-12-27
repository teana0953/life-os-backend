import type { ExpenseGroupRepository } from "../domain/expense-group-repository";
import type { Settlement } from "../domain/settlement";
import type { SettlementRepository } from "../domain/settlement-repository";
import type { SplitListFilter } from "../domain/split-history";
import { checkListFilter, verifyParticipation } from "./participation";

export interface ListSettlementsDeps {
  settlements: SettlementRepository;
  groups: ExpenseGroupRepository;
}

export async function listSettlements(deps: ListSettlementsDeps, callerUserId: string, filter: SplitListFilter): Promise<Settlement[]> {
  const caller = callerUserId.toLowerCase();

  const checked = await checkListFilter(deps.groups, caller, filter);
  const settlements = await deps.settlements.listForUser(caller, filter);
  const visible = await verifyParticipation(deps.groups, caller, { settlements }, checked);
  return visible.settlements;
}
