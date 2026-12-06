import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  createEntitlementFactsService,
  type ConfirmEntitlementPeriod,
  type EntitlementFactPolicy,
} from "../src/modules/entitlements/entitlement-facts.service.js";
import { resolveCurrentEntitlement } from "../src/modules/entitlements/entitlement.service.js";
import { isolatedDatabase } from "./helpers/isolated-database.js";

const instant = (day: number) => new Date(Date.UTC(2026, 11, day));
const issued = instant(1), evaluation = instant(2), expiry = instant(10);
let fixture: Awaited<ReturnType<typeof isolatedDatabase>>;

beforeAll(async () => { fixture = await isolatedDatabase(); }, 30_000);
afterAll(async () => { await fixture?.close(); });

async function user(reconciled = true) {
  const created = await fixture.db.user.create({ data: { email: `${randomUUID()}@example.test` } });
  if (reconciled) {
    await fixture.db.entitlementAccount.create({ data: {
      userId: created.id, verifiedAt: issued, provenance: "ISOLATED_CONFIRMED_ACCOUNT",
    } });
  }
  return created.id;
}

function purchase(userId: string): ConfirmEntitlementPeriod {
  return {
    userId, plan: "BASIC", source: "PURCHASE", sourceReference: `test:${randomUUID()}`,
    startsAt: issued, endsAt: expiry, confirmedAt: issued,
  };
}

const readyService = () => createEntitlementFactsService(fixture.db, async () => true, () => evaluation);
const current = (userId: string, at = evaluation) =>
  fixture.db.$transaction(tx => resolveCurrentEntitlement(tx, userId, at));

test("requires reconciled account and exact trusted confirmation before creating a paid fact", async () => {
  const missing = await user(false);
  const holder = await user();
  const input = purchase(holder);
  const policy = vi.fn<EntitlementFactPolicy>(async (_tx, fact) =>
    fact.action === "CONFIRM" && fact.account.userId === holder
    && fact.account.verifiedAt === issued.toISOString()
    && fact.account.provenance === "ISOLATED_CONFIRMED_ACCOUNT"
    && fact.period.source === "PURCHASE" && fact.period.sourceReference === input.sourceReference
    && fact.period.plan === "BASIC" && fact.period.startsAt === issued.toISOString()
    && fact.period.endsAt === expiry.toISOString() && fact.period.confirmedAt === issued.toISOString()
    && fact.at === evaluation.toISOString());
  const service = createEntitlementFactsService(fixture.db, policy, () => evaluation);

  await expect(service.confirmPeriod({ ...input, userId: missing })).rejects.toMatchObject({ code: "ENTITLEMENT_ACCOUNT_NOT_RECONCILED" });
  expect(policy).not.toHaveBeenCalled();
  await expect(service.confirmPeriod({ ...input, plan: "FLAGSHIP" })).rejects.toMatchObject({ code: "ENTITLEMENT_SOURCE_NOT_APPROVED" });
  await expect(service.confirmPeriod({ ...input, endsAt: instant(20) })).rejects.toMatchObject({ code: "ENTITLEMENT_SOURCE_NOT_APPROVED" });
  expect(await fixture.db.entitlementPeriod.count({ where: { userId: holder } })).toBe(0);
  await expect(service.confirmPeriod(input)).resolves.toMatchObject({ replayed: false, period: { plan: "BASIC", userId: holder } });
  await expect(current(holder)).resolves.toMatchObject({ status: "READY", plan: "BASIC" });
  await expect(current(holder, expiry)).resolves.toMatchObject({ status: "READY", plan: "FREE" });
});

test("deduplicates exact source facts and refuses changed facts or another account's source", async () => {
  const first = await user(), second = await user();
  const input = purchase(first);
  const service = readyService();
  const initial = await service.confirmPeriod(input);
  await expect(service.confirmPeriod({ ...input, startsAt: new Date(input.startsAt) })).resolves.toMatchObject({
    replayed: true, period: { id: initial.period.id },
  });
  await expect(service.confirmPeriod({ ...input, plan: "ADVANCED" })).rejects.toMatchObject({ code: "ENTITLEMENT_SOURCE_CONFLICT" });
  await expect(service.confirmPeriod({ ...input, userId: second })).rejects.toMatchObject({ code: "ENTITLEMENT_SOURCE_CONFLICT" });
  expect(await fixture.db.entitlementPeriod.count({ where: { sourceReference: input.sourceReference } })).toBe(1);
});

test("refuses active or unconfirmed overlapping schedule entries and allows adjacent periods", async () => {
  const holder = await user();
  const service = readyService();
  await service.confirmPeriod(purchase(holder));
  const overlap = purchase(holder);
  await expect(service.confirmPeriod(overlap)).rejects.toMatchObject({ code: "ENTITLEMENT_PERIOD_OVERLAP" });
  await expect(service.confirmPeriod({ ...overlap, plan: "ADVANCED", source: "GIFT" })).rejects.toMatchObject({ code: "ENTITLEMENT_PERIOD_OVERLAP" });

  await fixture.db.entitlementPeriod.create({ data: {
    ...purchase(holder), source: "GIFT", startsAt: instant(20), endsAt: instant(25), confirmedAt: null,
  } });
  await expect(service.confirmPeriod({ ...purchase(holder), startsAt: instant(20), endsAt: instant(25) }))
    .rejects.toMatchObject({ code: "ENTITLEMENT_PERIOD_OVERLAP" });
  await expect(service.confirmPeriod({ ...purchase(holder), plan: "ADVANCED", startsAt: expiry, endsAt: instant(20) }))
    .resolves.toMatchObject({ replayed: false });
  await expect(current(holder, new Date(expiry.getTime() - 1))).resolves.toMatchObject({ plan: "BASIC" });
  await expect(current(holder, expiry)).resolves.toMatchObject({ plan: "ADVANCED" });
});

test("revocation requires exact authoritative binding, is replayable and does not resurrect via confirmation", async () => {
  const holder = await user();
  const input = purchase(holder);
  const initial = await readyService().confirmPeriod(input);
  const revocation = {
    userId: holder, periodId: initial.period.id, source: "PURCHASE" as const,
    sourceReference: input.sourceReference, revokedAt: evaluation, revocationReference: "test:explicit-revocation",
  };
  const service = createEntitlementFactsService(fixture.db, async (_tx, fact) =>
    fact.action === "REVOKE" && fact.revocationReference === revocation.revocationReference
    && fact.revokedAt === evaluation.toISOString()
    && fact.period.id === initial.period.id && fact.period.userId === holder && fact.period.plan === "BASIC"
    && fact.period.sourceReference === input.sourceReference && fact.period.startsAt === issued.toISOString()
    && fact.period.endsAt === expiry.toISOString(), () => evaluation);
  await expect(service.revokePeriod({ ...revocation, sourceReference: "test:other-purchase" }))
    .rejects.toMatchObject({ code: "ENTITLEMENT_PERIOD_NOT_FOUND" });
  await expect(service.revokePeriod({ ...revocation, revokedAt: instant(3) }))
    .rejects.toMatchObject({ code: "INVALID_ENTITLEMENT_FACT" });
  await expect(service.revokePeriod({ ...revocation, revocationReference: "test:untrusted-proof" }))
    .rejects.toMatchObject({ code: "ENTITLEMENT_SOURCE_NOT_APPROVED" });
  await expect(current(holder)).resolves.toMatchObject({ plan: "BASIC" });
  await expect(service.revokePeriod(revocation)).resolves.toMatchObject({ replayed: false, period: { revokedAt: evaluation } });
  await expect(service.revokePeriod(revocation)).resolves.toMatchObject({ replayed: true });
  await expect(readyService().confirmPeriod(input)).resolves.toMatchObject({ replayed: true, period: { revokedAt: evaluation } });
  await expect(current(holder)).resolves.toMatchObject({ plan: "FREE" });
  await expect(readyService().confirmPeriod({ ...purchase(holder), startsAt: evaluation, confirmedAt: evaluation }))
    .resolves.toMatchObject({ replayed: false });
});

test("serializes concurrent conflicting schedules and rejects a raced source key across accounts", async () => {
  const holder = await user();
  const service = readyService();
  const sameAccount = await Promise.allSettled([
    service.confirmPeriod(purchase(holder)),
    service.confirmPeriod({ ...purchase(holder), plan: "FLAGSHIP" }),
  ]);
  expect(sameAccount.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(sameAccount.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "ENTITLEMENT_PERIOD_OVERLAP" } });

  const first = await user(), second = await user();
  const shared = purchase(first);
  const sameReference = await Promise.allSettled([
    service.confirmPeriod(shared),
    service.confirmPeriod({ ...shared, userId: second }),
  ]);
  expect(sameReference.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(sameReference.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "ENTITLEMENT_SOURCE_CONFLICT" } });
  expect(await fixture.db.entitlementPeriod.count({ where: { sourceReference: shared.sourceReference } })).toBe(1);
});
