import type { SplitListFilter } from "./split-history";
import type { CreateSettlementInput, Settlement } from "./settlement";

export interface SettlementRepository {
  /** Writes the settlement and its activity entry in one batch. The activity's actor is `createdByUserId`, already part of the input. */
  create(input: CreateSettlementInput): Promise<Settlement>;
  findById(id: string): Promise<Settlement | null>;
  /**
   * Returns whether a row was deleted. `actorUserId` is who deleted it: the
   * activity entry is written in the same batch, conditional on the delete
   * matching a row. `now` is that entry's `created_at`: the caller's clock, the
   * same one every other write path uses, never the database's.
   */
  delete(id: string, actorUserId: string, now: Date): Promise<boolean>;
  /** Scope participation in SQL even though the use case also verifies returned rows. */
  listForUser(userId: string, filter: SplitListFilter): Promise<Settlement[]>;
}
