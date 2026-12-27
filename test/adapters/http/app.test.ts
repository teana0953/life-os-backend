import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import type { CryptoKey, JSONWebKeySet, JWTVerifyGetKey } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../../src/adapters/http/app";
import type { DailyTargetRepository } from "../../../src/contexts/health/domain/daily-target-repository";
import type { FoodDictionaryRepository } from "../../../src/contexts/health/domain/food-dictionary-repository";
import type { MealRepository } from "../../../src/contexts/health/domain/meal-repository";
import type { WaterRepository } from "../../../src/contexts/health/domain/water-repository";
import type { BowelRepository } from "../../../src/contexts/health/domain/bowel-repository";
import type { BodyProfileRepository } from "../../../src/contexts/health/domain/body-profile-repository";
import type { ChaodaysClient } from "../../../src/contexts/health/domain/chaodays-client";
import type { VitalsRepository } from "../../../src/contexts/health/domain/vitals-repository";
import type { ExerciseRepository } from "../../../src/contexts/health/domain/exercise-repository";
import type { MenstrualRepository } from "../../../src/contexts/health/domain/menstrual-repository";
import type { User } from "../../../src/contexts/user/domain/user";
import type { UserDisplayNameRepository } from "../../../src/contexts/user/domain/user-display-name-repository";
import type { GetOrCreateUserInput, UserRepository } from "../../../src/contexts/user/domain/user-repository";
import { stubFriendInviteRepository, stubFriendshipRepository } from "./social-stubs";
import {
  stubExpenseGroupRepository,
  stubSettlementRepository,
  stubSplitActivityRepository,
  stubSplitBalanceRepository,
  stubSplitExpenseRepository,
  stubSplitFriendChecker,
  stubSplitOverviewRepository,
  stubSplitSpendingRepository,
} from "./split-stubs";
import { stubModelClient } from "./assistant-stubs";

// This suite only exercises /health and /api/me; the health-context routes have their own test file.
function notImplemented(): never {
  throw new Error("not implemented in this test's fakes");
}
const stubFoodDictionaryRepository: FoodDictionaryRepository = {
  search: notImplemented,
  findById: notImplemented,
  createCustom: notImplemented,
  favorite: notImplemented,
  unfavorite: notImplemented,
  listFavorites: notImplemented,
  findSharedById: notImplemented,
  createShared: notImplemented,
  updateSharedById: notImplemented,
};
const stubMealRepository: MealRepository = {
  upsertMealWithItems: notImplemented,
  createMeals: notImplemented,
  listMealsByDay: notImplemented,
  listMealsInRange: notImplemented,
  listLoggedDays: notImplemented,
  updateMealTime: notImplemented,
  deleteMeal: notImplemented,
  updateItem: notImplemented,
  deleteItem: notImplemented,
};
const stubDailyTargetRepository: DailyTargetRepository = {
  get: notImplemented,
  getLatestOnOrBefore: notImplemented,
  listInRange: notImplemented,
  set: notImplemented,
  setMany: notImplemented,
};
const stubWaterRepository: WaterRepository = {
  getIntake: notImplemented,
  addIntake: notImplemented,
  addIntakeMany: notImplemented,
  listIntakeRange: notImplemented,
  getTarget: notImplemented,
  getLatestTargetOnOrBefore: notImplemented,
  listTargetRange: notImplemented,
  setTarget: notImplemented,
  setTargetMany: notImplemented,
};
const stubBowelRepository: BowelRepository = {
  get: notImplemented,
  set: notImplemented,
  setMany: notImplemented,
  listRange: notImplemented,
};
const stubVitalsRepository: VitalsRepository = {
  get: notImplemented,
  set: notImplemented,
  setMany: notImplemented,
  getLatestWeight: notImplemented,
  getEarliestWeight: notImplemented,
  getWeightDayCount: notImplemented,
  listRange: notImplemented,
};
const stubBodyProfileRepository: BodyProfileRepository = {
  get: notImplemented,
  upsert: notImplemented,
};
const stubExerciseRepository: ExerciseRepository = {
  addEntry: notImplemented,
  listByDay: notImplemented,
  deleteEntry: notImplemented,
};
const stubMenstrualRepository: MenstrualRepository = {
  add: notImplemented,
  listByUser: notImplemented,
  update: notImplemented,
  delete: notImplemented,
};
const stubChaodaysClient: ChaodaysClient = {
  signIn: notImplemented,
  fetchWeightRecords: notImplemented,
  fetchDietRecords: notImplemented,
  fetchWaterRecords: notImplemented,
  fetchDefecationRecords: notImplemented,
  fetchDietMenus: notImplemented,
  fetchMenstruals: notImplemented,
};

const PROJECT_ID = "life-os-test";
const ISSUER = `https://securetoken.google.com/${PROJECT_ID}`;
const KEY_ID = "test-key-1";

let signingKey: CryptoKey;
let jwks: JWTVerifyGetKey;

async function validToken(): Promise<string> {
  return new SignJWT({ email: "alice@example.com", name: "Alice" })
    .setProtectedHeader({ alg: "RS256", kid: KEY_ID })
    .setSubject("uid-1")
    .setIssuedAt()
    .setIssuer(ISSUER)
    .setAudience(PROJECT_ID)
    .setExpirationTime("1h")
    .sign(signingKey);
}

async function tokenSignedByUnknownKey(): Promise<string> {
  const { privateKey } = await generateKeyPair("RS256");
  return new SignJWT({ email: "eve@example.com" })
    .setProtectedHeader({ alg: "RS256", kid: "not-in-jwks" })
    .setSubject("uid-eve")
    .setIssuedAt()
    .setIssuer(ISSUER)
    .setAudience(PROJECT_ID)
    .setExpirationTime("1h")
    .sign(privateKey);
}

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  signingKey = privateKey;
  const jwk = await exportJWK(publicKey);
  jwk.kid = KEY_ID;
  jwk.alg = "RS256";
  jwk.use = "sig";
  const keySet: JSONWebKeySet = { keys: [jwk] };
  jwks = createLocalJWKSet(keySet);
});

class InMemoryUserRepository implements UserRepository, UserDisplayNameRepository {
  private usersByFirebaseUid = new Map<string, User>();
  private nextId = 1;

  constructor(private readonly isAdmin: boolean = false) {}

  async getOrCreate(input: GetOrCreateUserInput): Promise<User> {
    const existing = this.usersByFirebaseUid.get(input.firebaseUid);
    if (existing) return existing;

    const user: User = {
      id: String(this.nextId++),
      firebaseUid: input.firebaseUid,
      email: input.email,
      displayName: input.displayName,
      timezone: "Asia/Taipei",
      isAdmin: this.isAdmin,
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    };
    this.usersByFirebaseUid.set(input.firebaseUid, user);
    return user;
  }

  async updateTimezone(userId: string, timezone: string): Promise<void> {
    for (const user of this.usersByFirebaseUid.values()) {
      if (user.id === userId) {
        user.timezone = timezone;
        return;
      }
    }
  }

  async updateDisplayName(userId: string, displayName: string): Promise<User | null> {
    const user = await this.getById(userId);
    if (!user) return null;
    user.displayName = displayName;
    return user;
  }

  async getById(userId: string): Promise<User | null> {
    for (const user of this.usersByFirebaseUid.values()) {
      if (user.id === userId) return user;
    }
    return null;
  }
}

function buildApp(
  overrides: {
    ping?: () => Promise<void>;
    userRepository?: UserRepository & Partial<UserDisplayNameRepository>;
    allowedWebOrigin?: string;
  } = {},
) {
  const userRepository = overrides.userRepository ?? new InMemoryUserRepository();
  return createApp({
    projectId: PROJECT_ID,
    jwks,
    userRepository,
    userDisplayNameRepository: {
      updateDisplayName: async (userId, displayName) => {
        if (!userRepository.updateDisplayName) {
          throw new Error("display-name repository not configured");
        }
        return userRepository.updateDisplayName(userId, displayName);
      },
    },
    foodDictionaryRepository: stubFoodDictionaryRepository,
    mealRepository: stubMealRepository,
    dailyTargetRepository: stubDailyTargetRepository,
    waterRepository: stubWaterRepository,
    bowelRepository: stubBowelRepository,
    vitalsRepository: stubVitalsRepository,
    exerciseRepository: stubExerciseRepository,
    menstrualRepository: stubMenstrualRepository,
    bodyProfileRepository: stubBodyProfileRepository,
    healthCalendarRepository: { listLoggedDays: async () => [] },
    chaodaysClient: stubChaodaysClient,
    pushSubscriptionRepository: {
      upsert: async () => {
        throw new Error("not implemented in this test's fakes");
      },
      listByUser: async () => {
        throw new Error("not implemented in this test's fakes");
      },
      deleteByEndpoint: async () => {
        throw new Error("not implemented in this test's fakes");
      },
    },
    pushDeliveryRepository: {
      registerSent: async () => {
        throw new Error("not implemented in this test's fakes");
      },
      markAcked: async () => {
        throw new Error("not implemented in this test's fakes");
      },
    },
    pushSender: {
      send: async () => {
        throw new Error("not implemented in this test's fakes");
      },
    },
    careItemRepository: {
      create: notImplemented,
      listByUser: notImplemented,
      get: notImplemented,
      getByScheduleId: notImplemented,
      update: notImplemented,
      delete: notImplemented,
      listActiveSchedules: notImplemented,
      listActiveSchedulesForUserOn: notImplemented,
      decrementStock: notImplemented,
      incrementStock: notImplemented,
    },
    careLogRepository: {
      upsertIfAbsent: notImplemented,
      getBySlot: notImplemented,
      listByUserAndDate: notImplemented,
      listByUserAndDateRange: notImplemented,
      upsert: notImplemented,
    },
    financeCategoryRepository: {
      listByUser: notImplemented,
      findById: notImplemented,
      findByUserTypeName: notImplemented,
      create: notImplemented,
      update: notImplemented,
      insertDefaultsIfMissing: notImplemented,
    },
    financeTransactionRepository: {
      create: notImplemented,
      findById: notImplemented,
      listByUserAndRange: notImplemented,
      update: notImplemented,
      delete: notImplemented,
      getMonthlySummaryRaw: notImplemented,
    },
    financeBudgetRepository: {
      upsert: notImplemented,
      findByUserAndCategory: notImplemented,
      delete: notImplemented,
      listWithSpent: notImplemented,
      getSpent: notImplemented,
      tryRecordAlert: notImplemented,
    },
    installmentPlanRepository: {
      createWithInstallments: notImplemented,
      findById: notImplemented,
      listInstallments: notImplemented,
      rewriteUpcoming: notImplemented,
      settle: notImplemented,
    },
      financeNetWorthRepository: {
        listAccounts: notImplemented,
        findAccountById: notImplemented,
        findAccountByUserKindName: notImplemented,
        createAccount: notImplemented,
        updateAccount: notImplemented,
        reorderAccounts: notImplemented,
        insertDefaultAccountsIfMissing: notImplemented,
        upsertSnapshot: notImplemented,
        listMonthValues: notImplemented,
        getMonthlyTotals: notImplemented,
        findPreviousSnapshotMonth: notImplemented,
        getTrend: notImplemented,
      },
    budgetAlertNotifier: {
      notify: notImplemented,
    },
    vapidPublicKey: "",
    friendshipRepository: stubFriendshipRepository,
    friendInviteRepository: stubFriendInviteRepository,
    expenseGroupRepository: stubExpenseGroupRepository,
    splitExpenseRepository: stubSplitExpenseRepository,
    splitBalanceRepository: stubSplitBalanceRepository,
    splitFriendChecker: stubSplitFriendChecker,
    splitOverviewRepository: stubSplitOverviewRepository,
    splitSettlementRepository: stubSettlementRepository,
    splitActivityRepository: stubSplitActivityRepository,
    splitSpendingRepository: stubSplitSpendingRepository,
    modelClient: stubModelClient,
    ping: overrides.ping ?? (async () => {}),
    allowedWebOrigin: overrides.allowedWebOrigin,
  });
}

describe("CORS", () => {
  it("reflects an allowed localhost origin", async () => {
    const app = buildApp();

    const res = await app.request("/health", { headers: { Origin: "http://localhost:5000" } });

    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5000");
  });

  it("does not allow a foreign origin", async () => {
    const app = buildApp();

    const res = await app.request("/health", { headers: { Origin: "https://evil.example.com" } });

    expect(res.headers.get("access-control-allow-origin")).not.toBe("https://evil.example.com");
  });

  it("reflects the configured production web origin", async () => {
    const app = buildApp({ allowedWebOrigin: "https://life-os.pages.dev" });

    const res = await app.request("/health", { headers: { Origin: "https://life-os.pages.dev" } });

    expect(res.headers.get("access-control-allow-origin")).toBe("https://life-os.pages.dev");
  });

  it("still rejects a non-configured production origin", async () => {
    const app = buildApp({ allowedWebOrigin: "https://life-os.pages.dev" });

    const res = await app.request("/health", { headers: { Origin: "https://other.pages.dev" } });

    expect(res.headers.get("access-control-allow-origin")).not.toBe("https://other.pages.dev");
  });

  it("answers preflight for /api/me allowing the Authorization header", async () => {
    const app = buildApp();

    const res = await app.request("/api/me", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5000",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization",
      },
    });

    expect(res.status).toBeLessThan(300);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5000");
    expect((res.headers.get("access-control-allow-headers") ?? "").toLowerCase()).toContain("authorization");
  });

  it("lets the browser cache the preflight for 7200 seconds", async () => {
    const app = buildApp();

    const res = await app.request("/api/me", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5000",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization",
      },
    });

    expect(res.status).toBeLessThan(300);
    // Exact value, not just presence: shrinking the cache window is the
    // regression this guards against, and it would pass any truthiness check.
    expect(res.headers.get("access-control-max-age")).toBe("7200");
  });
});

describe("GET /health", () => {
  it("returns 200 {ok:true} when the database ping succeeds", async () => {
    const app = buildApp({ ping: async () => {} });

    const res = await app.request("/health");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("returns 503 {ok:false} when the database ping fails", async () => {
    const app = buildApp({
      ping: async () => {
        throw new Error("connection refused");
      },
    });

    const res = await app.request("/health");

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });
  });
});

describe("GET /api/me", () => {
  it("returns 401 when there is no Authorization header", async () => {
    const app = buildApp();

    const res = await app.request("/api/me");

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("returns 401 for a malformed Authorization header", async () => {
    const app = buildApp();

    const res = await app.request("/api/me", { headers: { Authorization: "NotBearer abc" } });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("returns 401 for a token with an invalid signature", async () => {
    const app = buildApp();
    const token = await tokenSignedByUnknownKey();

    const res = await app.request("/api/me", { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("returns 200 with the user JSON for a valid token, creating the user on first call", async () => {
    const repo = new InMemoryUserRepository();
    const app = buildApp({ userRepository: repo });
    const token = await validToken();

    const res = await app.request("/api/me", { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      id: expect.any(String),
      firebase_uid: "uid-1",
      email: "alice@example.com",
      display_name: "Alice",
      created_at: "2026-01-01T00:00:00.000Z",
      is_admin: false,
    });
  });

  it("returns is_admin: true for an administrator", async () => {
    const repo = new InMemoryUserRepository(true);
    const app = buildApp({ userRepository: repo });
    const token = await validToken();

    const res = await app.request("/api/me", { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(200);
    expect((await res.json()) as { is_admin: boolean }).toMatchObject({ is_admin: true });
  });

  it("reuses the same user record across calls (no duplicate)", async () => {
    const repo = new InMemoryUserRepository();
    const app = buildApp({ userRepository: repo });
    const token = await validToken();

    const first = (await (await app.request("/api/me", { headers: { Authorization: `Bearer ${token}` } })).json()) as { id: string };
    const second = (await (await app.request("/api/me", { headers: { Authorization: `Bearer ${token}` } })).json()) as { id: string };

    expect(second.id).toBe(first.id);
  });

  it("returns 500 {error:'internal'} without leaking details when the repository throws", async () => {
    const app = buildApp({
      userRepository: {
        async getOrCreate() {
          throw new Error("connection string: postgres://user:secret@host/db");
        },
        async updateTimezone() {
          throw new Error("not implemented in this test's fakes");
        },
        async getById() {
          throw new Error("not implemented in this test's fakes");
        },
      },
    });
    const token = await validToken();

    const res = await app.request("/api/me", { headers: { Authorization: `Bearer ${token}` } });

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: "internal" });
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("logs the innermost cause of a multi-layer error but still returns a clean 500", async () => {
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const pgError = Object.assign(new Error("duplicate key value"), {
      code: "23505",
      detail: "constraint violated, params: sensitive-uid-999",
    });
    const wrapped = new Error("DrizzleQueryError: insert into users failed, postgres://user:hunter2@host/db", {
      cause: pgError,
    });
    const app = buildApp({
      userRepository: {
        async getOrCreate() {
          throw wrapped;
        },
        async updateTimezone() {
          throw new Error("not implemented in this test's fakes");
        },
        async getById() {
          throw new Error("not implemented in this test's fakes");
        },
      },
    });
    const token = await validToken();

    const res = await app.request("/api/me", { headers: { Authorization: `Bearer ${token}` } });
    const bodyText = await res.text();

    expect(res.status).toBe(500);
    expect(bodyText).toBe(JSON.stringify({ error: "internal" }));
    expect(bodyText).not.toContain("hunter2");
    expect(bodyText).not.toContain("sensitive-uid-999");
    expect(bodyText).not.toContain("DrizzleQueryError");
    expect(bodyText).not.toContain("duplicate key value");

    const loggedText = consoleErrorSpy.mock.calls.map((call) => JSON.stringify(call)).join("\n");
    expect(loggedText).toContain("23505");
    expect(loggedText).not.toContain("hunter2");
    expect(loggedText).not.toContain("sensitive-uid-999");

    consoleErrorSpy.mockRestore();
  });
});

describe("PATCH /api/me", () => {
  it("requires authentication", async () => {
    const res = await buildApp().request("/api/me", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ display_name: "New name" }),
    });

    expect(res.status).toBe(401);
  });

  it("trims, persists, and returns the chosen display name", async () => {
    const repo = new InMemoryUserRepository();
    const app = buildApp({ userRepository: repo });
    const token = await validToken();

    const updated = await app.request("/api/me", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ display_name: "  小明  " }),
    });
    const reread = await app.request("/api/me", {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(updated.status).toBe(200);
    expect((await updated.json()) as { display_name: string }).toMatchObject({
      display_name: "小明",
    });
    expect((await reread.json()) as { display_name: string }).toMatchObject({
      display_name: "小明",
    });
  });

  it.each(["   ", "x".repeat(51)])("rejects invalid display name %j", async (displayName) => {
    const app = buildApp();
    const token = await validToken();

    const res = await app.request("/api/me", {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ display_name: displayName }),
    });

    expect(res.status).toBe(400);
  });
});

// batch-screen-reads: the two batch routes sit behind the same auth middleware,
// and adding them left every granular read still addressable — an unregistered
// path answers 404, so a 401 here is proof the route is registered.
describe("batch read routes", () => {
  it.each(["/api/health-overview?day=2026-08-20", "/api/home-summary?day=2026-08-20"])(
    "registers %s behind auth",
    async (path) => {
      const res = await buildApp().request(path);

      expect(res.status).toBe(401);
    },
  );

  it.each([
    "/api/water?day=2026-08-20",
    "/api/bowel?day=2026-08-20",
    "/api/vitals?day=2026-08-20",
    "/api/vitals/range?from=2026-07-22&to=2026-08-20",
    "/api/meals?day=2026-08-20",
    "/api/daily-target?day=2026-08-20",
    "/api/exercise?day=2026-08-20",
    "/api/exercise/activities",
    "/api/menstrual",
    "/api/weight-goal",
    "/api/health-calendar?month=2026-08",
    "/api/food-items/favorites",
    "/api/care/today",
    "/api/care/range?from=2026-07-22&to=2026-08-20",
    "/api/finance/budgets?month=2026-08",
    "/api/finance/networth?month=2026-08",
    "/api/split/balances",
  ])("keeps %s individually addressable", async (path) => {
    const res = await buildApp().request(path);

    expect(res.status).toBe(401);
  });
});
