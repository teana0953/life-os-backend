import { DrizzleSplitOverviewRepository } from "../../src/contexts/split/adapters/drizzle-split-overview-repository";
import { DrizzleBalanceRepository } from "../../src/contexts/split/adapters/drizzle-balance-repository";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DrizzleExpenseGroupRepository } from "../../src/contexts/split/adapters/drizzle-expense-group-repository";
import { DrizzleSettlementRepository } from "../../src/contexts/split/adapters/drizzle-settlement-repository";
import { DrizzleSplitExpenseRepository } from "../../src/contexts/split/adapters/drizzle-split-expense-repository";
import { listExpenses } from "../../src/contexts/split/application/list-expenses";
import { listSettlements } from "../../src/contexts/split/application/list-settlements";
import { listHistory } from "../../src/contexts/split/application/list-history";
import { GroupNotFound, SplitHistoryChanged } from "../../src/contexts/split/domain/errors";
import { createTestDb, insertExpense, insertGroup, insertMember, insertSettlement, insertUser, type TestDb } from "./harness";

const a = "11111111-1111-1111-1111-111111111111";
const b = "22222222-2222-2222-2222-222222222222";
const c = "33333333-3333-3333-3333-333333333333";
const groupId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const day = "2026-04-04";

describe("split history", () => {
  let harness: TestDb;
  const statements: string[] = [];
  const getDb = () => harness.db;
  const deps = {
    expenses: new DrizzleSplitExpenseRepository(getDb),
    settlements: new DrizzleSettlementRepository(getDb),
    groups: new DrizzleExpenseGroupRepository(getDb),
  };

  beforeAll(async () => {
    harness = await createTestDb({ onQuery: (query) => statements.push(query) });
  });
  afterAll(async () => harness.close());
  beforeEach(async () => {
    await harness.resetDb();
    const db = getDb();
    await insertUser(db, a, "a@example.com", "Ann");
    await insertUser(db, b, "b@example.com", "Bob");
    await insertUser(db, c, "c@example.com", "Cid");
    await insertGroup(db, groupId, "Trip", b);
    await insertMember(db, groupId, a);
    await insertMember(db, groupId, b);
    for (const id of [a, b, c]) {
      await insertExpense(db, { id, groupId, payerUserId: b, day, amount: 10, shares: [{ userId: b, amount: 10 }] });
    }
    await insertSettlement(db, { id: a, fromUserId: b, toUserId: a, day, amount: 10, groupId });
    await insertSettlement(db, { id: b, fromUserId: b, toUserId: a, day: "2026-04-03", amount: 10 });
    await insertSettlement(db, { id: c, fromUserId: b, toUserId: c, day: "2026-04-05", amount: 10 });
    // A legacy microsecond timestamp must compare at the same precision as the JS cursor.
    await db.execute(sql`update split_expense set created_at = '2026-04-04 01:02:03.123900Z'`);
    await db.execute(sql`update split_expense set created_at = '2026-04-04 01:02:03.124Z' where id = ${a}`);
    await db.execute(sql`update split_settlement set created_at = '2026-04-04 01:02:03.123Z' where id = ${a}`);
  });

  const overview = new DrizzleSplitOverviewRepository(getDb);
  const balances = new DrizzleBalanceRepository(getDb);

  it.each([undefined, groupId])("reads balances, history and cursor in one repeatable snapshot (group %s)", async (groupId) => {
    const expectedHistory = await listHistory(deps, a, { groupId });
    const personal = await balances.balancesForUser(a, day);
    const group = groupId ? await balances.balancesForGroup(groupId) : [];
    statements.length = 0;
    const result = await overview.getOverview(a, day, groupId);
    expect(statements[0]).toBe("BEGIN");
    expect(statements[1]).toMatch(/^SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY/i);
    expect(statements.at(-1)).toBe("COMMIT");
    expect(statements.filter(q => q === "BEGIN")).toHaveLength(1);
    expect(result).toEqual({ balances: personal, groupBalances: group, history: expectedHistory });
  });

  it("rejects non-members even if they have personal balances", async () => {
    await expect(overview.getOverview(c, day, groupId)).rejects.toThrow(GroupNotFound);
  });

  it("refills the first page when a concurrent edit removes the viewer before share enrichment", async () => {
    await getDb().execute(sql`delete from split_settlement`);
    await insertExpense(getDb(), {
      id: groupId, payerUserId: b, day: "2026-04-05", amount: 10, shares: [{ userId: a, amount: 10 }],
    });
    const list = deps.expenses.listForUser.bind(deps.expenses);
    const read = vi.spyOn(deps.expenses, "listForUser").mockImplementationOnce(async (...args) => {
      const rows = await list(...args);
      await deps.expenses.update(groupId, {
        day: "2026-04-05", payerUserId: b, amount: 10, currency: "TWD", description: "Trip",
        splitMode: "exact", categoryName: null, shares: [{ userId: c, amount: 10 }],
      }, [], new Date(), b);
      // The initial row selection saw the old shares, while the subsequent share query saw the new ones.
      rows[0] = (await list(c, {}))[0];
      return rows;
    });
    try {
      const first = await listHistory(deps, a, { limit: 1 });
      expect(first.entries.map(row => row.data.id)).toEqual([a]);
      expect(first.nextCursor).not.toBeNull();
      const rest = await listHistory(deps, a, { cursor: first.nextCursor! });
      expect(rest.entries.map(row => row.data.id)).toEqual([c, b]);
    } finally {
      read.mockRestore();
    }
  });

  it("stops after one first-page retry when edits continue", async () => {
    let version = 0;
    const revisions = vi.spyOn(deps.expenses, "countVisibleExpenseEdits").mockImplementation(async () => version++);
    const reads = vi.spyOn(deps.expenses, "listForUser");
    try {
      await expect(listHistory(deps, a, { groupId })).rejects.toThrow(SplitHistoryChanged);
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      revisions.mockRestore();
      reads.mockRestore();
    }
  });

  it.each([undefined, groupId])("invalidates a cursor when edits cross the page boundary (group %s)", async (groupId) => {
    const first = await listHistory(deps, a, { groupId, limit: 1 });
    expect(first.entries[0].data.id).toBe(a);
    for (const [id, newDay] of [[a, "2026-04-02"], [b, "2026-04-09"]]) {
      await deps.expenses.update(id, {
        day: newDay, payerUserId: b, amount: 10, currency: "TWD", description: "Trip",
        splitMode: "exact", categoryName: null, shares: [{ userId: b, amount: 10 }],
      }, [], new Date("2026-04-10T12:00:00.001Z"), b);
    }
    await expect(listHistory(deps, a, { groupId, cursor: first.nextCursor! })).rejects.toThrow("history changed");
    const restarted = await listHistory(deps, a, { groupId, limit: 1 });
    const rest = await listHistory(deps, a, { groupId, cursor: restarted.nextCursor! });
    expect([...restarted.entries, ...rest.entries].filter(row => row.type === "expense").map(row => row.data.id))
      .toEqual([b, c, a]);
  });

  it("invalidates on overlapping writes even when the edit diff omitted the day", async () => {
    const first = await listHistory(deps, a, { limit: 1 });
    await deps.expenses.update(b, {
      day: "2026-04-09", payerUserId: b, amount: 10, currency: "TWD", description: "Trip",
      splitMode: "exact", categoryName: null, shares: [{ userId: b, amount: 10 }],
    }, [], new Date(), b);
    // Concurrent writers can both compare against the same pre-batch day.
    await getDb().execute(sql`update split_activity set changed_fields = array['description'] where type = 'expense_updated'`);
    await expect(listHistory(deps, a, { cursor: first.nextCursor! })).rejects.toThrow("history changed");
  });

  it("bounds each source before enrichment and pages by day, millisecond, kind, then id", async () => {
    expect((await deps.expenses.listForUser(a, { page: { limit: 1 } })).map(row => row.id)).toEqual([a]);
    expect((await deps.settlements.listForUser(a, { page: { limit: 1 } })).map(row => row.id)).toEqual([a]);
    const first = await listHistory(deps, a, { limit: 2 });
    expect(first.entries.map(entry => [entry.type, entry.data.id])).toEqual([["expense", a], ["settlement", a]]);
    await insertExpense(getDb(), { id: groupId, payerUserId: a, day: "2026-04-05", amount: 10, shares: [] });
    const second = await listHistory(deps, a, { limit: 1, cursor: first.nextCursor! });
    expect(second.entries.map(entry => entry.data.id)).toEqual([c]);
    const last = await listHistory(deps, a, { limit: 2, cursor: second.nextCursor! });
    expect(last.entries.map(entry => [entry.type, entry.data.id])).toEqual([["expense", b], ["settlement", b]]);
    expect(last.nextCursor).toBeNull();
  });

  it("returns 20, 20 and 1 by default without losing ties across a page boundary", async () => {
    const ids = Array.from({ length: 36 }, (_, i) => `44444444-4444-4444-4444-${String(i).padStart(12, "0")}`);
    for (const id of ids) {
      await insertSettlement(getDb(), { id, fromUserId: a, toUserId: b, day: "2026-04-06", amount: 10 });
    }
    await getDb().execute(sql`update split_settlement set created_at = '2026-04-06 08:00:00.001Z' where day = '2026-04-06'`);
    const first = await listHistory(deps, a, {});
    const snapshot = await overview.getOverview(a, day);
    expect(snapshot.history).toEqual(first);
    const second = await listHistory(deps, a, { cursor: snapshot.history.nextCursor! });
    const third = await listHistory(deps, a, { cursor: second.nextCursor! });
    expect([first, second, third].map(page => page.entries.length)).toEqual([20, 20, 1]);
    expect(third.nextCursor).toBeNull();
    const entries = [...first.entries, ...second.entries, ...third.entries];
    expect(entries.slice(0, ids.length).map(entry => entry.data.id)).toEqual(ids.reverse());
    expect(new Set(entries.map(entry => entry.type + entry.data.id)).size).toBe(41);
  });

  async function seedGroupOnlyViewer() {
    const db = getDb();
    const viewer = await insertUser(db, "dddddddd-dddd-dddd-dddd-dddddddddddd", "viewer@example.com");
    for (let i = 0; i < 23; i++) {
      const id = `55555555-5555-5555-5555-${String(i).padStart(12, "0")}`;
      await insertGroup(db, id, `Trip ${i}`, b);
      for (const member of [viewer, b, c]) await insertMember(db, id, member);
      await insertExpense(db, { id, groupId: id, payerUserId: b, day, amount: 10, shares: [{ userId: c, amount: 10 }] });
      await insertSettlement(db, { id, groupId: id, fromUserId: c, toUserId: b, day, amount: 10 });
    }

    statements.length = 0;
    return viewer;
  }

  function membershipReads() {
    return statements.filter(query => query.match(/\bfrom "(\w+)"/i)?.[1] === "expense_group_member");
  }

  it.each([
    ["expenses", listExpenses, 5],
    ["settlements", listSettlements, 3],
  ] as const)("returns all 23 %s with one group membership query", async (_, list, maxQueries) => {
    const viewer = await seedGroupOnlyViewer();
    const rows = await list(deps, viewer, {});
    expect(new Set(rows.map(row => row.groupId)).size).toBe(23);
    expect(rows).toHaveLength(23);
    expect(membershipReads()).toHaveLength(1);
    expect(statements.length).toBeLessThanOrEqual(maxQueries);

    statements.length = 0;
    const direct = await list(deps, b, {});
    expect(direct.length).toBeGreaterThanOrEqual(23);
    expect(membershipReads()).toHaveLength(0);
  });

  it("checks group-only access to both history sources in one query across 23 groups", async () => {
    const viewer = await seedGroupOnlyViewer();
    const page = await listHistory(deps, viewer, { limit: 100 });
    expect(page.entries.filter(entry => entry.type === "expense")).toHaveLength(23);
    expect(page.entries.filter(entry => entry.type === "settlement")).toHaveLength(23);
    // Four expense reads (rows, shares, names, schedules), two settlement reads, one membership check and two revision reads.
    expect(statements.length).toBeLessThanOrEqual(9);
    expect(membershipReads()).toHaveLength(1);
  });

  it("rechecks membership even if both repositories return rows from a group the caller cannot access", async () => {
    const expenses = await deps.expenses.listForUser(a, { groupId });
    const settlements = await deps.settlements.listForUser(a, { groupId });
    expect(expenses).toHaveLength(3);
    expect(settlements).toHaveLength(1);
    const expenseList = vi.spyOn(deps.expenses, "listForUser").mockResolvedValue(expenses);
    const settlementList = vi.spyOn(deps.settlements, "listForUser").mockResolvedValue(settlements);
    try {
      await expect(listExpenses(deps, c, {})).resolves.toEqual([]);
      await expect(listSettlements(deps, c, {})).resolves.toEqual([]);
      await expect(listHistory(deps, c, {})).resolves.toEqual({ entries: [], nextCursor: null });
    } finally {
      expenseList.mockRestore();
      settlementList.mockRestore();
    }
  });

  it("limits group history to that group's expenses, even for members with no shares", async () => {
    const first = await listHistory(deps, a, { groupId, limit: 2 });
    expect(first.entries.map(entry => [entry.type, entry.data.id])).toEqual([["expense", a], ["expense", c]]);
    const last = await listHistory(deps, a, { groupId, cursor: first.nextCursor! });
    expect(last.entries.map(entry => entry.data.id)).toEqual([b]);
    expect(last.nextCursor).toBeNull();
    await expect(listHistory(deps, c, { groupId })).rejects.toThrow(GroupNotFound);
  });
});
