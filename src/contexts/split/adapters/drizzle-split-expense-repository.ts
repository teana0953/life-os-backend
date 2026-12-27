import { visibleTo } from "./drizzle-split-activity-repository";
import { historyWindow } from "./history-window";
import { and, eq, exists, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { Db } from "../../../shared/db/client";
// `financeTransaction` is another context's table, and importing it here is
// deliberate (design.md D2): the mirrors have to be in the *same* `db.batch`
// as the expense, and only this adapter builds that batch. The dependency is
// on `shared/db/schema`, which CLAUDE.md allows an adapter to use — nothing
// from `contexts/finance/` is imported, and nothing about *what* a mirror
// contains is decided here. Do not "fix" this by moving the write into the
// finance context: a second statement outside the batch is exactly the
// non-atomic mirror the design rules out.
import { expenseGroupMember, financeTransaction, splitActivity, splitExpense, splitShare, users } from "../../../shared/db/schema";
import { grouplessAudience } from "./split-activity-audience";
import type { ShareMirrorRow } from "../domain/shares-mirror";
import type { CreateSplitExpenseInput, ShareSchedule, SplitExpense, SplitMode, SplitShare, SplitShareInput, UpdateSplitExpenseFields } from "../domain/split-expense";
import { splitDisplayName } from "../domain/display-name";
import type { SplitExpenseRepository, SplitExpenseWriteResult } from "../domain/split-expense-repository";
import type { SplitSpendingAmount } from "../domain/split-spending";
import type { SplitSpendingRepository } from "../domain/split-spending-repository";
import type { SplitListFilter } from "../domain/split-history";

type SplitExpenseRow = typeof splitExpense.$inferSelect;
type SplitShareRow = typeof splitShare.$inferSelect;

/**
 * Names come from a `users` join, not from the writer's friend list: a share
 * holder can see co-participants who are neither their friend nor in any
 * group they belong to, so nothing else on the client can resolve them.
 */
export function toShare(row: SplitShareRow, name: string, schedule: ShareSchedule | undefined): SplitShare {
  // Spread rather than `schedule: undefined`, so an unscheduled share has no
  // such key at all — the same absent-not-zeroed rule the balance's progress
  // field follows, and what lets a client tell "no schedule" from "a schedule
  // that finished".
  return { userId: row.userId, amount: row.amount, displayName: name, ...(schedule ? { schedule } : {}) };
}

/** Keys a derived schedule by the (expense, holder) pair it belongs to. */
function scheduleKey(expenseId: string, userId: string): string {
  return `${expenseId}:${userId}`;
}

function toExpense(
  row: SplitExpenseRow,
  shareRows: SplitShareRow[],
  names: Map<string, string>,
  schedules: Map<string, ShareSchedule>,
): SplitExpense {
  const shares = shareRows.map((share) =>
    toShare(share, names.get(share.userId) ?? share.userId, schedules.get(scheduleKey(share.expenseId, share.userId))),
  );
  return expenseWithShares(row, names.get(row.payerUserId) ?? row.payerUserId, shares);
}

export function expenseWithShares(row: SplitExpenseRow, payerDisplayName: string, shares: SplitShare[]): SplitExpense {
  return {
    id: row.id,
    groupId: row.groupId,
    payerUserId: row.payerUserId,
    payerDisplayName,
    createdByUserId: row.createdByUserId,
    amount: row.amount,
    currency: row.currency,
    description: row.description,
    day: row.day,
    splitMode: row.splitMode as SplitMode,
    categoryName: row.categoryName,
    shares,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function sharesToRows(expenseId: string, shares: SplitShareInput[]) {
  return shares.map((share) => ({ expenseId, userId: share.userId, amount: share.amount }));
}

/**
 * A planned mirror as a `finance_transaction` row. `categorySource: "mirror"`
 * is what later marks the category as still following the split — omitting it
 * would let the column take its `'manual'` default and freeze every mirror's
 * category forever (design.md D6).
 */
function mirrorToRow(mirror: ShareMirrorRow) {
  return {
    userId: mirror.userId,
    type: "expense",
    amount: mirror.amount,
    currency: mirror.currency,
    categoryId: mirror.categoryId,
    day: mirror.day,
    note: mirror.note,
    splitExpenseId: mirror.splitExpenseId,
    categorySource: "mirror",
    // 1-based period position for a scheduled mirror, null for an ordinary
    // lump one — the third component of the identity key (split-installments
    // tasks 0.1/5.1). `?? null` rather than leaving the key out: an
    // explicit `undefined` value here would be ambiguous with "column not
    // specified" depending on the driver, and the column has no default.
    installmentNo: mirror.installmentNo ?? null,
  };
}

/**
 * The columns a written mirror has to hand back. Two of them can differ from
 * what was planned: `category_id`, which the upsert below keeps at its stored
 * value while the owner has recategorised the row, and `note`, which the
 * upsert never overwrites at all once the owner has edited it (D18). The
 * caller's budget check runs off the category, so it has to come from the
 * statement's own `RETURNING` rather than from the plan.
 */
const MIRROR_RETURNING = {
  userId: financeTransaction.userId,
  amount: financeTransaction.amount,
  currency: financeTransaction.currency,
  categoryId: financeTransaction.categoryId,
  day: financeTransaction.day,
  note: financeTransaction.note,
  installmentNo: financeTransaction.installmentNo,
} as const;

type WrittenMirrorRow = { userId: string; amount: number; currency: string; categoryId: string; day: string; note: string | null; installmentNo: number | null };

/** `split_expense_id` is not read back: every one of these rows belongs to the expense being written. */
function writtenMirrors(splitExpenseId: string, rows: WrittenMirrorRow[]): ShareMirrorRow[] {
  return rows.map((row) => ({ ...row, splitExpenseId, installmentNo: row.installmentNo ?? undefined }));
}

/**
 * `userId` participates in an expense when they are its payer or hold a
 * share — an `EXISTS` against `split_share` rather than a join, so it never
 * duplicates the expense row per share. Shared by every branch of
 * `listForUser`'s filter.
 */
function participatesIn(db: Db, userId: string) {
  return or(
    eq(splitExpense.payerUserId, userId),
    exists(
      db
        .select({ one: sql`1` })
        .from(splitShare)
        .where(and(eq(splitShare.expenseId, splitExpense.id), eq(splitShare.userId, userId))),
    ),
  );
}

/**
 * `userId` can see a *grouped* expense by being a member of its group, with
 * no share of their own — the same definition `isParticipant` uses in the
 * application layer. Without this the unfiltered listing and the
 * `?group_id=` listing disagreed about what the caller can see: a group
 * expense they hold no share in appeared in the second and not the first.
 */
function memberOfExpenseGroup(db: Db, userId: string) {
  return exists(
    db
      .select({ one: sql`1` })
      .from(expenseGroupMember)
      .where(and(eq(expenseGroupMember.groupId, splitExpense.groupId), eq(expenseGroupMember.userId, userId))),
  );
}

export function visibleExpenses(db: Db, userId: string, groupId?: string) {
  const member = memberOfExpenseGroup(db, userId);
  return groupId === undefined
    ? or(participatesIn(db, userId), member)
    : and(eq(splitExpense.groupId, groupId), member);
}

/**
 * What an edit touched, from the fixed vocabulary the `split_activity` CHECK
 * enforces (issue #74).
 *
 * `shares` covers both halves of a split change — who is in it, and how much
 * each of them owes — because both move somebody's balance. A reshuffle
 * between the same two people adds and removes nobody and can leave the total
 * untouched, so the participant sets alone would call it no change at all.
 *
 * An empty list is a real answer: a client re-sending identical values is an
 * ordinary event, `PUT` being a whole replace.
 */
function describeEdit(
  previous: { payerUserId: string; amount: number; currency: string; description: string; day: string },
  previousShares: { userId: string; amount: number }[],
  next: UpdateSplitExpenseFields,
): { changedFields: string[]; addedUserIds: string[]; removedUserIds: string[] } {
  const before = new Map(previousShares.map((share) => [share.userId, share.amount]));
  const after = new Map(next.shares.map((share) => [share.userId, share.amount]));
  const addedUserIds = [...after.keys()].filter((userId) => !before.has(userId));
  const removedUserIds = [...before.keys()].filter((userId) => !after.has(userId));
  const sharesChanged =
    addedUserIds.length > 0 ||
    removedUserIds.length > 0 ||
    [...after.entries()].some(([userId, amount]) => before.get(userId) !== amount);

  const changedFields = [
    ...(previous.amount !== next.amount ? ["amount"] : []),
    ...(previous.currency !== next.currency ? ["currency"] : []),
    ...(previous.description !== next.description ? ["description"] : []),
    ...(previous.day !== next.day ? ["day"] : []),
    ...(previous.payerUserId !== next.payerUserId ? ["payer"] : []),
    ...(sharesChanged ? ["shares"] : []),
  ];
  return { changedFields, addedUserIds, removedUserIds };
}

/** Driven adapter: implements SplitExpenseRepository via Drizzle + Neon; also SplitSpendingRepository (see `splitSpendingForUser`) since both read `split_expense`/`split_share`. */
export class DrizzleSplitExpenseRepository implements SplitExpenseRepository, SplitSpendingRepository {
  constructor(private readonly getDb: () => Db) {}

  /**
   * Writes the expense row, its share rows and its activity entry in a single
   * `db.batch` — the only way to keep them atomic on `drizzle-orm/neon-http`,
   * which has no `transaction()` support. `input.id` is generated by the caller
   * (`crypto.randomUUID()`) precisely so the share rows' `expense_id` is
   * known before either statement is sent (design.md).
   *
   * The actor is `createdByUserId`: whoever recorded the expense, which need
   * not be the payer. No extra parameter is needed here, unlike `update` and
   * `delete`, where the caller's identity is not part of the input.
   *
   * `mirrors` are the share holders' finance transactions, already decided by
   * the application layer; this method only places them in the batch, and
   * hands back what the statement actually wrote (`SplitExpenseWriteResult`).
   */
  async create(input: CreateSplitExpenseInput, mirrors: ShareMirrorRow[]): Promise<SplitExpenseWriteResult> {
    const db = this.getDb();
    const now = new Date();
    const expenseInsert = db.insert(splitExpense).values({
      id: input.id,
      groupId: input.groupId,
      payerUserId: input.payerUserId,
      createdByUserId: input.createdByUserId,
      amount: input.amount,
      currency: input.currency,
      description: input.description,
      day: input.day,
      splitMode: input.splitMode,
      categoryName: input.categoryName,
      createdAt: now,
      updatedAt: now,
    });
    const shareInsert = db.insert(splitShare).values(sharesToRows(input.id, input.shares));
    const activityInsert = db.insert(splitActivity).values({
      type: "expense_created",
      actorUserId: input.createdByUserId,
      groupId: input.groupId,
      subjectId: input.id,
      amount: input.amount,
      currency: input.currency,
      description: input.description,
      audienceUserIds:
        input.groupId === null
          ? grouplessAudience([input.createdByUserId, input.payerUserId, ...input.shares.map((share) => share.userId)])
          : null,
      createdAt: now,
    });
    // **ORDER: the mirror insert must come AFTER `expenseInsert`, and this is
    // not a style choice.** `finance_transaction.split_expense_id`'s foreign
    // key is checked immediately, so a mirror sent first references a row that
    // does not exist yet and every creation fails with a foreign key error.
    // The batch is spelled out per branch rather than assembled by spreading,
    // so the mirror statement's result keeps a known position in the tuple.
    let written: ShareMirrorRow[] = [];
    if (mirrors.length > 0) {
      const mirrorInsert = db.insert(financeTransaction).values(mirrors.map(mirrorToRow)).returning(MIRROR_RETURNING);
      const [, , mirrorRows] = await db.batch([expenseInsert, shareInsert, mirrorInsert, activityInsert]);
      written = writtenMirrors(input.id, mirrorRows);
    } else {
      await db.batch([expenseInsert, shareInsert, activityInsert]);
    }

    const names = await this.namesFor([input.payerUserId, ...input.shares.map((share) => share.userId)]);
    return {
      expense: {
        id: input.id,
        groupId: input.groupId,
        payerUserId: input.payerUserId,
        payerDisplayName: names.get(input.payerUserId) ?? input.payerUserId,
        createdByUserId: input.createdByUserId,
        amount: input.amount,
        currency: input.currency,
        description: input.description,
        day: input.day,
        splitMode: input.splitMode,
        categoryName: input.categoryName,
        shares: input.shares.map((share) => ({ ...share, displayName: names.get(share.userId) ?? share.userId })),
        createdAt: now,
        updatedAt: now,
      },
      mirrors: written,
    };
  }



  async findById(id: string): Promise<SplitExpense | null> {
    const db = this.getDb();
    const [row] = await db.select().from(splitExpense).where(eq(splitExpense.id, id)).limit(1);
    if (!row) return null;
    const shares = await db.select().from(splitShare).where(eq(splitShare.expenseId, id));
    // The payer is included deliberately: they need not hold a share.
    return toExpense(
      row,
      shares,
      await this.namesFor([row.payerUserId, ...shares.map((share) => share.userId)]),
      await this.schedulesFor([id]),
    );
  }

  /**
   * Replaces the row and atomically swaps its shares: delete every existing
   * share, insert the new set, update the row's fields — all in one batch
   * (design.md: never a two-step insert that can leave shares that don't sum
   * to the amount). The existence check happens before the batch is built —
   * `update`'s own row lock inside a batch is not something we can branch on
   * mid-batch, and the application layer already re-checks existence via
   * `findById` before ever calling this.
   *
   * The activity entry joins that batch, and its audience is the union of the
   * participants **before and after** the edit (tasks 1b.5). Taking only the
   * new set would mean the one person an edit can hurt most — someone whose
   * share was removed, and whose balance therefore just changed — is the one
   * person never told about it.
   *
   * **The mirrors are upserted, never swapped like the shares.** A share
   * holder may have recategorised their own copy, and delete-then-insert
   * would silently throw that away — and would leave the partial unique index
   * with nothing to catch, since no second row would ever exist to collide
   * (design.md D5/D6).
   */
  async update(id: string, fields: UpdateSplitExpenseFields, mirrors: ShareMirrorRow[], now: Date, actorUserId: string): Promise<SplitExpenseWriteResult | null> {
    const db = this.getDb();
    const [existing] = await db
      .select({
        id: splitExpense.id,
        groupId: splitExpense.groupId,
        payerUserId: splitExpense.payerUserId,
        amount: splitExpense.amount,
        // Read so the activity entry can say what the edit actually touched
        // (issue #74) — without them "someone modified this" is all the
        // timeline can offer for every edit that left the amount alone.
        currency: splitExpense.currency,
        description: splitExpense.description,
        day: splitExpense.day,
      })
      .from(splitExpense)
      .where(eq(splitExpense.id, id))
      .limit(1);
    if (!existing) return null;

    // Read before the batch replaces them, and now for **every** expense, not
    // only groupless ones: freezing an audience needs this for groupless
    // rows, but the split diff needs it either way, and a change to the split
    // is the change this timeline most exists to report.
    const previousShares = await db
      .select({ userId: splitShare.userId, amount: splitShare.amount })
      .from(splitShare)
      .where(eq(splitShare.expenseId, id));
    const previousShareUserIds = previousShares.map((row) => row.userId);
    const edit = describeEdit(existing, previousShares, fields);
    const editedNames = await this.namesFor([...edit.addedUserIds, ...edit.removedUserIds]);

    const deleteShares = db.delete(splitShare).where(eq(splitShare.expenseId, id));
    const insertShares = db.insert(splitShare).values(sharesToRows(id, fields.shares));
    const updateExpense = db
      .update(splitExpense)
      .set({
        payerUserId: fields.payerUserId,
        amount: fields.amount,
        currency: fields.currency,
        description: fields.description,
        day: fields.day,
        splitMode: fields.splitMode,
        categoryName: fields.categoryName,
        updatedAt: now,
      })
      .where(eq(splitExpense.id, id));
    const activityInsert = db.insert(splitActivity).values({
      type: "expense_updated",
      actorUserId,
      groupId: existing.groupId,
      subjectId: id,
      amount: fields.amount,
      // Always recorded, even when the edit left the amount alone: "someone
      // modified this" with no numbers is the entry that says nothing
      // (design.md D6). A reader compares the two.
      previousAmount: existing.amount,
      currency: fields.currency,
      description: fields.description,
      changedFields: edit.changedFields,
      // Names, not ids: an entry has to render after the expense it describes
      // is gone, and the person dropped from a split is exactly the reader
      // whose balance moved without being told.
      addedDisplayNames: edit.addedUserIds.map((userId) => editedNames.get(userId) ?? userId),
      removedDisplayNames: edit.removedUserIds.map((userId) => editedNames.get(userId) ?? userId),
      audienceUserIds:
        existing.groupId === null
          ? grouplessAudience([
              actorUserId,
              existing.payerUserId,
              ...previousShareUserIds,
              fields.payerUserId,
              ...fields.shares.map((share) => share.userId),
            ])
          : null,
      createdAt: now,
    });

    // The identity key is `(user_id, split_expense_id)`, not the share id:
    // the shares above are deleted and reinserted on every edit, so their ids
    // are new each time. `targetWhere` repeats the partial index's predicate,
    // which Postgres requires to match a partial unique index (the same shape
    // `drizzle-finance-budget-repository` uses).
    //
    // `category_id` is overwritten only while the row is still following the
    // split. That condition is a `CASE` inside the SET list rather than a
    // `DO UPDATE ... WHERE`, because the latter skips the *whole* row — the
    // amount would stop following the split too. `note` is deliberately
    // absent: it is written once at creation and belongs to the owner
    // afterwards (D18), and `category_source` is absent so a user's 'manual'
    // is never reset by someone else's edit.
    // `RETURNING` is what makes the upsert's own outcome observable: for a row
    // its owner has recategorised, the `CASE` keeps the stored category, so
    // the planned category and the written one differ. The caller's
    // budget-alert check runs off what comes back here.
    //
    // Built lazily because `.values([])` is not a statement drizzle will
    // build: when nobody gets a mirror there is nothing to upsert, only the
    // delete below.
    //
    // Two upserts, not one: `ON CONFLICT` takes a single target, and a mirror
    // is arbitrated by one of two partial indexes depending on whether it is a
    // lump (`installment_no is null`) or a period. Sending period rows at the
    // lump target does not merely miss — the period index then raises an
    // unhandled unique violation and the whole edit fails, which is what
    // editing any scheduled expense used to do.
    const MIRROR_SET = {
      amount: sql`excluded.amount`,
      currency: sql`excluded.currency`,
      day: sql`excluded.day`,
      categoryId: sql`case when ${financeTransaction.categorySource} = 'mirror' then excluded.category_id else ${financeTransaction.categoryId} end`,
      updatedAt: now,
    };
    const lumpMirrors = mirrors.filter((mirror) => mirror.installmentNo == null);
    const periodMirrors = mirrors.filter((mirror) => mirror.installmentNo != null);
    const lumpUpsert = () =>
      db
        .insert(financeTransaction)
        .values(lumpMirrors.map(mirrorToRow))
        .onConflictDoUpdate({
          target: [financeTransaction.userId, financeTransaction.splitExpenseId],
          targetWhere: sql`split_expense_id is not null and installment_no is null`,
          set: MIRROR_SET,
        })
        .returning(MIRROR_RETURNING);
    const periodUpsert = () =>
      db
        .insert(financeTransaction)
        .values(periodMirrors.map(mirrorToRow))
        .onConflictDoUpdate({
          target: [financeTransaction.userId, financeTransaction.splitExpenseId, financeTransaction.installmentNo],
          targetWhere: sql`split_expense_id is not null and installment_no is not null`,
          set: MIRROR_SET,
        })
        .returning(MIRROR_RETURNING);
    // Anyone who is no longer a share holder loses their mirror. Set-based on
    // purpose: it needs no knowledge of who held a share before the edit, so
    // the deliberate "never read a grouped expense's previous share holders"
    // optimisation above survives. `notInArray(col, [])` renders as `true` in
    // drizzle-orm 0.45.2, which is the wanted behaviour when nobody is left.
    const mirrorDelete = db
      .delete(financeTransaction)
      .where(
        and(
          eq(financeTransaction.splitExpenseId, id),
          notInArray(
            financeTransaction.userId,
            mirrors.map((mirror) => mirror.userId),
          ),
        ),
      );
    // The upserts alone are not a replace: whatever the new mirrors have no
    // conflict target for survives alongside them, and there are three ways
    // for that to happen — a shortened schedule's dropped periods, a schedule
    // that went away (its periods have no lump row to conflict with), and a
    // lump that became a schedule (the old lump row has no period to conflict
    // with). All three charged the holder twice; the second and third are
    // reachable by editing any split without re-sending the schedule.
    //
    // So: one condition per holder in the new mirror list, saying "delete
    // everything of this holder's for this expense that the new set does not
    // account for". Per holder, never per expense — one expense can carry
    // several independently-scheduled holders, and a per-expense delete would
    // take the untouched ones with it. `periodMirrors` may be empty for a
    // holder, and `highest` is then 0, which makes the scheduled branch's
    // `installment_no > 0` unreachable — hence the explicit kind test rather
    // than leaning on the number.
    const highestPeriodPerHolder = new Map<string, number>();
    for (const mirror of periodMirrors) {
      const current = highestPeriodPerHolder.get(mirror.userId) ?? 0;
      highestPeriodPerHolder.set(mirror.userId, Math.max(current, mirror.installmentNo ?? 0));
    }
    const holderIds = [...new Set(mirrors.map((mirror) => mirror.userId))];
    const dropConditions = holderIds.map((holderId) => {
      const highest = highestPeriodPerHolder.get(holderId);
      const staleRows =
        highest === undefined
          ? // Unscheduled now: every period row of theirs is stale.
            sql`${financeTransaction.installmentNo} is not null`
          : // Scheduled now: the lump row is stale, and so is any period past
            // the new last one.
            // Parenthesised: `AND` binds tighter than `OR`, so without them
            // the holder and expense predicates only guard the first branch
            // and the second deletes that period across the whole table.
            sql`(${financeTransaction.installmentNo} is null or ${financeTransaction.installmentNo} > ${highest})`;
      return and(eq(financeTransaction.userId, holderId), eq(financeTransaction.splitExpenseId, id), staleRows);
    });
    // One delete per holder — the statement count follows the holder count,
    // never the period count (`db.batch`'s limit is undocumented).
    const droppedPeriodDeletes = dropConditions.map((condition) =>
      db.delete(financeTransaction).where(condition),
    );
    // Same reason as `create`: two spelled-out batches rather than a spread,
    // so the upsert's returned rows have a known position.
    let written: ShareMirrorRow[] = [];
    const head = [deleteShares, insertShares, updateExpense] as const;
    const tail = [mirrorDelete, ...droppedPeriodDeletes, activityInsert] as const;
    if (lumpMirrors.length > 0 && periodMirrors.length > 0) {
      const result = await db.batch([...head, lumpUpsert(), periodUpsert(), ...tail]);
      // Position 0-2: head; 3: lumpUpsert; 4: periodUpsert; 5+: tail (droppedPeriodDeletes + activityInsert)
      const lumpRows = result[3];
      const periodRows = result[4];
      written = [...writtenMirrors(id, lumpRows), ...writtenMirrors(id, periodRows)];
    } else if (lumpMirrors.length > 0) {
      const result = await db.batch([...head, lumpUpsert(), ...tail]);
      // Position 0-2: head; 3: lumpUpsert; 4+: tail (droppedPeriodDeletes + activityInsert)
      const lumpRows = result[3];
      written = writtenMirrors(id, lumpRows);
    } else if (periodMirrors.length > 0) {
      const result = await db.batch([...head, periodUpsert(), ...tail]);
      // Position 0-2: head; 3: periodUpsert; 4+: tail (droppedPeriodDeletes + activityInsert)
      const periodRows = result[3];
      written = writtenMirrors(id, periodRows);
    } else {
      await db.batch([...head, ...tail]);
    }

    const expense = await this.findById(id);
    return expense === null ? null : { expense, mirrors: written };
  }

  /**
   * `on delete cascade` on `split_share.expense_id` takes the shares with it,
   * so one statement deletes the expense — but the activity entry must be
   * written in the same transaction, and it is the one entry that cannot be
   * assembled in JavaScript: after the delete the amount, the description and
   * (for a groupless expense) the entire list of participants are gone, and
   * they are exactly what makes "A deleted the $2000 dinner" readable.
   *
   * So the entry is an `INSERT ... SELECT ... FROM split_expense WHERE id = ?
   * FOR UPDATE`: it takes its snapshot from the row it is about, and it writes
   * **only if that row is there**. A separate existence check before the batch
   * would not do — two concurrent deletes would both pass it, one would match
   * no row and report 404 to its caller, and the timeline would still claim the
   * deletion happened twice.
   *
   * **LOCK: `FOR UPDATE` is what actually closes that race; the condition alone
   * only narrows it.** neon-http's `db.batch` is one **READ COMMITTED**
   * transaction, and in READ COMMITTED *each statement takes its own snapshot*.
   * Without the lock, this INSERT's snapshot can still see the row while the
   * DELETE below — re-evaluated after a concurrent deleter commits — matches
   * nothing: the entry is committed, `false` comes back, the caller gets a 404,
   * and the timeline claims a deletion this request never performed. That is
   * exactly the failure design.md D3 exists to rule out. With `FOR UPDATE` the
   * INSERT takes the row lock, so the two transactions are serialised on it:
   * the loser either blocks until the winner commits and then re-checks against
   * a row that is gone (selecting nothing, and its DELETE matches nothing), or
   * it holds the lock and the other one waits. Exactly one of them writes an
   * entry, and it is the one whose DELETE matched.
   *
   * The `array_agg` in the audience expression does not conflict with it:
   * Postgres rejects `FOR UPDATE` only at a query level that aggregates, and
   * that aggregate lives in a scalar sub-select, a level of its own. `OF e`
   * names the one relation that must be locked; `split_share` need not be, it
   * cascades from the row that is.
   *
   * **UNPROVEN BY THIS SUITE.** PGlite is a single connection with no second
   * session, so no test here can make two of these transactions overlap — the
   * race cannot be reproduced, only argued from Postgres' documented READ
   * COMMITTED behaviour. What the suite does assert is that the emitted SQL
   * carries the lock ("the emitted SQL takes a row lock" in
   * split-activity-write.test.ts). Deleting the `for update` line reddens that
   * case and nothing else.
   *
   * **ORDER: the insert must come BEFORE the delete, and this is not a style
   * choice.** Placed after it, the SELECT runs inside the same transaction
   * where the expense and its cascaded shares are already gone, matches
   * nothing, and silently writes no activity — forever, for every deletion.
   * Nothing would go red: "a delete matching no row records nothing" passes
   * even better when *nothing* is ever recorded. Only a test that deletes a row
   * that really exists and then looks for the entry catches it.
   *
   * **CLOCK: `created_at` comes from the caller's `now` — the Worker's clock —
   * never from the database's `now()`, and this is not interchangeable.** Every
   * other write path passes a JS `Date`, which has millisecond resolution;
   * Postgres' `now()` has microsecond resolution. The keyset cursor for the
   * timeline round-trips the timestamp through a JS `Date` (`toISOString()`),
   * which truncates those microseconds — so a cursor built from a
   * microsecond-precision row lands *above* the rows just below it and they
   * become unreachable by any page, permanently.
   *
   * Resolution is only half of it: the two clocks are also *different clocks*.
   * The Worker's and Neon's can disagree by whatever their skew is, so mixing
   * them puts entries in an order neither machine ever saw — an entry written
   * after another can sort before it, and the cursor then pages straight past
   * whatever fell between. **The Worker's clock is the authoritative one for
   * `created_at`**, because it is the one every other write path already uses
   * and the only one the application can hand to a batch as a value; the
   * database's is used nowhere in this timeline. One clock, one resolution, for
   * all eight write paths. Do not "simplify" this back to `now()` or to
   * the column's `defaultNow()`; PGlite's `now()` is millisecond-resolution, so
   * the test suite cannot see the difference (harness.ts boundary 2) — only
   * Neon can.
   */
  async delete(id: string, actorUserId: string, now: Date): Promise<boolean> {
    const db = this.getDb();
    const activityInsert = db.execute(sql`
      insert into ${splitActivity}
        (type, actor_user_id, group_id, subject_id, amount, currency, description, audience_user_ids, created_at)
      select
        'expense_deleted',
        ${actorUserId}::uuid,
        e.group_id,
        e.id,
        e.amount,
        e.currency,
        e.description,
        case when e.group_id is null then (
          select array_agg(distinct participant)
          from unnest(
            array[${actorUserId}::uuid, e.payer_user_id]
              || coalesce(array(select s.user_id from ${splitShare} s where s.expense_id = e.id), '{}'::uuid[])
          ) as participant
        ) end,
        ${now.toISOString()}::timestamptz
      from ${splitExpense} e
      where e.id = ${id}::uuid
      for update of e
    `);
    const expenseDelete = db.delete(splitExpense).where(eq(splitExpense.id, id)).returning({ id: splitExpense.id });
    const [, deleted] = await db.batch([activityInsert, expenseDelete]);
    return deleted.length > 0;
  }

  /**
   * `userId`'s expenses matching `filter`, scoped in SQL (design.md: never a
   * post-filter). `group_id=<id>` returns every expense in that group — the
   * use case has already verified the caller is a member before calling this,
   * and group membership counts as participation independent of shares.
   * `with=<userId>` is groupless expenses where both sides participate.
   * Neither given lists everything the caller participates in — including
   * grouped expenses they can see through membership alone, so the
   * unfiltered listing and the `group_id=` listing agree on what is visible.
   */
  /**
   * Each (expense, holder) pair's repayment schedule, derived from the mirror
   * rows rather than stored a second time on `split_share`: the mirrors are
   * what the schedule *is*, and a stored copy could disagree with them after
   * any edit. Reads other users' `finance_transaction` rows, which is safe
   * here for the same reason the balance's progress query does it — this runs
   * server-side over an expense the caller already has access to, and only
   * period counts and per-period amounts come back out.
   */
  private async schedulesFor(expenseIds: string[]): Promise<Map<string, ShareSchedule>> {
    if (expenseIds.length === 0) return new Map();
    const rows = await this.getDb()
      .select({
        expenseId: financeTransaction.splitExpenseId,
        userId: financeTransaction.userId,
        periods: sql<number>`count(*)::int`,
        perPeriodAmount: sql<number>`max(${financeTransaction.amount})::int`,
      })
      .from(financeTransaction)
      .where(
        and(
          inArray(financeTransaction.splitExpenseId, expenseIds),
          sql`${financeTransaction.installmentNo} is not null`,
        ),
      )
      .groupBy(financeTransaction.splitExpenseId, financeTransaction.userId);
    return new Map(
      rows.map((row) => [
        scheduleKey(row.expenseId ?? "", row.userId),
        { periods: row.periods, perPeriodAmount: row.perPeriodAmount },
      ]),
    );
  }

  async countVisibleExpenseEdits(userId: string, groupId?: string): Promise<number> {
    const db = this.getDb();
    const [row] = await visibleExpenseEditsQuery(db, userId, groupId);
    return row.edits;
  }

  async listForUser(userId: string, filter: SplitListFilter): Promise<SplitExpense[]> {
    const db = this.getDb();

    const where =
      filter.groupId !== undefined
        ? eq(splitExpense.groupId, filter.groupId)
        : filter.withUserId !== undefined
          ? and(isNull(splitExpense.groupId), participatesIn(db, userId), participatesIn(db, filter.withUserId))
          : visibleExpenses(db, userId);

    const query = db.select().from(splitExpense);
    const window = historyWindow(splitExpense, "expense", filter.page?.before);
    const rows = filter.page
      ? await query.where(and(where, window.condition)).orderBy(...window.order).limit(filter.page.limit)
      : await query.where(where);
    if (rows.length === 0) return [];

    const shares = await db.select().from(splitShare).where(
      inArray(
        splitShare.expenseId,
        rows.map((row) => row.id),
      ),
    );
    const sharesByExpense = new Map<string, SplitShareRow[]>();
    for (const share of shares) {
      const list = sharesByExpense.get(share.expenseId) ?? [];
      list.push(share);
      sharesByExpense.set(share.expenseId, list);
    }
    const names = await this.namesFor([...rows.map((row) => row.payerUserId), ...shares.map((share) => share.userId)]);
    const schedules = await this.schedulesFor(rows.map((row) => row.id));
    return rows.map((row) => toExpense(row, sharesByExpense.get(row.id) ?? [], names, schedules));
  }

  /**
   * `userId`'s own `split_share.amount` total per currency for expenses whose
   * `day` falls in `month`, aggregated in SQL (`GROUP BY` currency) — never
   * by loading shares into memory (design.md). Currency lives on
   * `split_expense`, not `split_share`, hence the join. Deliberately counts
   * the payer's own share (they really spent it) and never a settlement
   * (settlements live in `split_settlement`, a separate table there is
   * nothing to filter out of) — the opposite of `DrizzleBalanceRepository`,
   * which excludes the payer's own share because it answers "who owes whom",
   * not "what did I spend" (see `SplitSpendingRepository`).
   */
  async splitSpendingForUser(userId: string, month: string): Promise<SplitSpendingAmount[]> {
    const db = this.getDb();
    const rows = await db
      .select({ currency: splitExpense.currency, amount: sql<string>`SUM(${splitShare.amount})` })
      .from(splitShare)
      .innerJoin(splitExpense, eq(splitExpense.id, splitShare.expenseId))
      .where(and(eq(splitShare.userId, userId), sql`to_char(${splitExpense.day}, 'YYYY-MM') = ${month}`))
      .groupBy(splitExpense.currency);
    return rows.map((row) => ({ currency: row.currency, amount: Number(row.amount) }));
  }

  /**
   * One lookup for every distinct participant across the whole result, rather
   * than a join that would duplicate the expense row per share.
   */
  private async namesFor(userIds: string[]): Promise<Map<string, string>> {
    const distinct = [...new Set(userIds)];
    if (distinct.length === 0) return new Map();
    const rows = await this.getDb()
      .select({ id: users.id, displayName: users.displayName, email: users.email })
      .from(users)
      .where(inArray(users.id, distinct));
    return new Map(rows.map((row) => [row.id, splitDisplayName(row.displayName, row.email)]));
  }
}

export function visibleExpenseEditsQuery(db: Db, userId: string, groupId?: string) {
  // Edits append an event in the write batch. Its changedFields is computed
  // before that batch, so concurrent writes can move a day without naming it.
  return db.select({ edits: sql<number>`count(*)`.mapWith(Number) })
    .from(splitActivity)
    .where(and(
      visibleTo(db, userId),
      groupId === undefined ? undefined : eq(splitActivity.groupId, groupId),
      eq(splitActivity.type, "expense_updated"),
    ));
}
