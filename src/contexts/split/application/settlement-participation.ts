import type { Settlement } from "../domain/settlement";

export function participatesInSettlement(settlement: Settlement, userId: string, callerGroupIds: ReadonlySet<string>): boolean {
  const id = userId.toLowerCase();
  if (settlement.fromUserId === id || settlement.toUserId === id) return true;
  return settlement.groupId !== null && callerGroupIds.has(settlement.groupId.toLowerCase());
}
