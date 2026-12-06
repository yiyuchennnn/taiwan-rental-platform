import { randomUUID } from "node:crypto";
import type { PaidPlan, EntitlementSource } from "@prisma/client";
import { afterAll, beforeAll, expect, test } from "vitest";
import { isolatedDatabase } from "./helpers/isolated-database.js";
import { createEffectiveImageQuotaReader, parseApprovedImageQuotaConfig } from "../src/modules/entitlements/image-quota.js";
import { createListingImageCapacityAuthorizer } from "../src/modules/media/listing-image-capacity.js";

// These deliberately tiny capacities are isolated technical fixtures, never
// approved production plan capacities or GB promises.
const fixtureConfig = (limits = { FREE: "100", BASIC: "1000", ADVANCED: "2000", FLAGSHIP: "3000" }) =>
  parseApprovedImageQuotaConfig(JSON.stringify({ version: "isolated-test-v1", approvedAt: "2026-12-01T00:00:00.000Z",
    approvalReference: "test-only-no-billing-or-storage-provider", limits }))!;
const at = new Date("2026-12-02T12:00:00.000Z");
const start = new Date("2026-12-01T00:00:00.000Z");
const end = new Date("2026-12-03T12:00:00.000Z");
let env: Awaited<ReturnType<typeof isolatedDatabase>>;

beforeAll(async () => { env = await isolatedDatabase(); }, 30000);
afterAll(async () => { await env?.close(); });

async function account(verifiedAt: Date | null = start) {
  const user = await env.db.user.create({ data: { email: `${randomUUID()}@example.test` } });
  await env.db.entitlementAccount.create({ data: { userId: user.id, verifiedAt, provenance: "isolated-quota-fixture" } });
  return user.id;
}

async function period(userId: string, patch: {
  plan?: PaidPlan; source?: EntitlementSource; sourceReference?: string; startsAt?: Date;
  endsAt?: Date; confirmedAt?: Date | null; revokedAt?: Date | null;
} = {}) {
  return env.db.entitlementPeriod.create({ data: { userId, plan: "BASIC", source: "PURCHASE", sourceReference: randomUUID(),
    startsAt: start, endsAt: end, confirmedAt: start, ...patch } });
}

type Reader = ReturnType<typeof createEffectiveImageQuotaReader>;
async function read(reader: Reader, userId: string) {
  return env.db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    return reader(tx, userId);
  });
}

test("unreconciled or missing account facts never imply the approved free cap", async () => {
  const reader = createEffectiveImageQuotaReader(fixtureConfig(), () => at);
  const missing = await env.db.user.create({ data: { email: `${randomUUID()}@example.test` } });
  const unverified = await account(null);
  const futureVerification = await account(new Date(at.getTime() + 1));
  await period(unverified, { plan: "FLAGSHIP" });
  expect(await read(reader, missing.id)).toBeNull();
  expect(await read(reader, unverified)).toBeNull();
  expect(await read(reader, futureVerification)).toBeNull();
  expect(await read(reader, randomUUID())).toBeNull();
});

test("a reconciled account with no current period uses only its explicit approved FREE cap", async () => {
  const user = await account();
  expect(await read(createEffectiveImageQuotaReader(fixtureConfig(), () => at), user)).toBe(100n);
  const zero = fixtureConfig({ FREE: "0", BASIC: "1000", ADVANCED: "2000", FLAGSHIP: "3000" });
  expect(await read(createEffectiveImageQuotaReader(zero, () => at), user)).toBe(0n);
});

test.each([
  ["BASIC", "PURCHASE", 1000n], ["ADVANCED", "PURCHASE", 2000n], ["FLAGSHIP", "PURCHASE", 3000n],
  ["BASIC", "GIFT", 1000n], ["ADVANCED", "GIFT", 2000n], ["FLAGSHIP", "GIFT", 3000n],
] as const)("current confirmed %s / %s uses the same approved plan capacity", async (plan, source, expected) => {
  const user = await account(); await period(user, { plan, source });
  expect(await read(createEffectiveImageQuotaReader(fixtureConfig(), () => at), user)).toBe(expected);
});

test("future gifts do not activate early; unconfirmed active facts remain unavailable", async () => {
  const user = await account();
  let now = new Date(at.getTime() - 1);
  const gift = await period(user, { source: "GIFT", plan: "ADVANCED", startsAt: at, confirmedAt: null });
  const reader = createEffectiveImageQuotaReader(fixtureConfig(), () => now);
  expect(await read(reader, user)).toBe(100n);
  now = at;
  expect(await read(reader, user)).toBeNull();
  await env.db.entitlementPeriod.update({ where: { id: gift.id }, data: { confirmedAt: new Date(at.getTime() + 1) } });
  expect(await read(reader, user)).toBeNull();
  await env.db.entitlementPeriod.update({ where: { id: gift.id }, data: { confirmedAt: at } });
  expect(await read(reader, user)).toBe(2000n);
});

test("adjacent confirmed periods switch exactly at the half-open expiration boundary", async () => {
  const user = await account(); let now = new Date(at.getTime() - 1);
  await period(user, { plan: "BASIC", endsAt: at });
  await period(user, { plan: "FLAGSHIP", startsAt: at });
  const reader = createEffectiveImageQuotaReader(fixtureConfig(), () => now);
  expect(await read(reader, user)).toBe(1000n);
  now = at;
  expect(await read(reader, user)).toBe(3000n);
});

test("expiry between reservation and attachment reads applies the current lower cap without a 48-hour grace", async () => {
  const user = await account(); let now = new Date(at.getTime() - 1);
  const paid = await period(user, { plan: "ADVANCED", endsAt: at });
  const reader = createEffectiveImageQuotaReader(fixtureConfig(), () => now);
  expect(await read(reader, user)).toBe(2000n);
  now = at;
  expect(await read(reader, user)).toBe(100n);
  now = new Date(at.getTime() + 47 * 60 * 60 * 1000);
  expect(await read(reader, user)).toBe(100n);
  expect(await env.db.entitlementPeriod.findUnique({ where: { id: paid.id } })).toMatchObject({ endsAt: at, revokedAt: null });
});

test("revocation is observed on the next read rather than cached as a paid plan", async () => {
  const user = await account(); const paid = await period(user, { plan: "FLAGSHIP" });
  const reader = createEffectiveImageQuotaReader(fixtureConfig(), () => at);
  expect(await read(reader, user)).toBe(3000n);
  await env.db.entitlementPeriod.update({ where: { id: paid.id }, data: { revokedAt: at } });
  expect(await read(reader, user)).toBe(100n);
});

test("different active grades or any unconfirmed active source fail closed", async () => {
  const conflict = await account();
  await period(conflict, { plan: "BASIC" }); await period(conflict, { plan: "FLAGSHIP", source: "GIFT" });
  const uncertain = await account();
  await period(uncertain, { plan: "BASIC" }); await period(uncertain, { plan: "BASIC", confirmedAt: null, source: "GIFT" });
  const reader = createEffectiveImageQuotaReader(fixtureConfig(), () => at);
  expect(await read(reader, conflict)).toBeNull();
  expect(await read(reader, uncertain)).toBeNull();
});

test("same-grade confirmed sources never add their capacities", async () => {
  const user = await account();
  await period(user, { plan: "ADVANCED" }); await period(user, { plan: "ADVANCED", source: "GIFT" });
  expect(await read(createEffectiveImageQuotaReader(fixtureConfig(), () => at), user)).toBe(2000n);
});

test("missing the current plan approval never falls back to another configured plan", async () => {
  const paid = await account(); await period(paid, { plan: "ADVANCED" });
  const free = await account();
  const partial = parseApprovedImageQuotaConfig(JSON.stringify({ ...fixtureConfig(), limits: { FREE: "100", BASIC: "1000" } }));
  expect(await read(createEffectiveImageQuotaReader(partial, () => at), paid)).toBeNull();
  const noFree = parseApprovedImageQuotaConfig(JSON.stringify({ ...fixtureConfig(), limits: { ADVANCED: "2000" } }));
  expect(await read(createEffectiveImageQuotaReader(noFree, () => at), free)).toBeNull();
});

test("billing source replay cannot grant another period or multiply the image limit", async () => {
  const user = await account(); const sourceReference = randomUUID();
  await period(user, { sourceReference });
  await expect(period(user, { sourceReference })).rejects.toMatchObject({ code: "P2002" });
  const reader = createEffectiveImageQuotaReader(fixtureConfig(), () => at);
  expect(await read(reader, user)).toBe(1000n);
  expect(await read(reader, user)).toBe(1000n);
  expect(await env.db.entitlementPeriod.count({ where: { userId: user } })).toBe(1);
});

test("account plan provenance and approved config snapshots remain isolated and exact", async () => {
  const first = await account(); await period(first, { plan: "BASIC" });
  const second = await account(); await period(second, { plan: "FLAGSHIP" });
  const original = { ...fixtureConfig(), limits: { BASIC: "1000", FLAGSHIP: "9007199254740993" } };
  const reader = createEffectiveImageQuotaReader(original, () => at);
  original.limits.BASIC = "999999";
  original.approvedAt = "2099-01-01T00:00:00.000Z";
  expect(await read(reader, first)).toBe(1000n);
  expect(await read(reader, second)).toBe(9007199254740993n);
  expect((await env.db.entitlementAccount.findUniqueOrThrow({ where: { userId: first } })).provenance).toBe("isolated-quota-fixture");
});

test("approved reader composes with the real listing ledger authorizer without guessing a missing source", async () => {
  const user = await account(); await period(user);
  const authorized = createListingImageCapacityAuthorizer(createEffectiveImageQuotaReader(fixtureConfig(), () => at));
  await env.db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user} FOR UPDATE`;
    await expect(authorized(tx, user, 1000n)).resolves.toBeUndefined();
    await expect(authorized(tx, user, 1001n)).rejects.toMatchObject({ status: 409, code: "IMAGE_CAPACITY_EXCEEDED" });
  });
  const unavailable = createListingImageCapacityAuthorizer(createEffectiveImageQuotaReader(null, () => at));
  await env.db.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user} FOR UPDATE`;
    await expect(unavailable(tx, user, 1n)).rejects.toMatchObject({ status: 503, code: "IMAGE_CAPACITY_UNAVAILABLE" });
  });
});
