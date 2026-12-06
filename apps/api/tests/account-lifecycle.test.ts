import argon2 from "argon2";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { isolatedDatabase } from "./helpers/isolated-database.js";
import { createSessionService } from "../src/modules/auth/session.service.js";
import { createAccountRouter } from "../src/modules/accounts/account.routes.js";
import { createAccountService, type AccountOptions } from "../src/modules/accounts/account.service.js";
import type { AccountPauseFacts } from "../src/modules/accounts/account.schema.js";
import { createAccountRecoveryLimiter } from "../src/modules/accounts/recovery-limiter.js";

let fixture: Awaited<ReturnType<typeof isolatedDatabase>>;
let passwordHash: string;
const password = "IsolatedAccountPassword123!";
const limits = { maxAttempts: 40, windowMs: 60_000, maxKeys: 500, previewTtlMs: 30_000 };
const peer = "isolated-peer";
beforeAll(async () => {
  fixture = await isolatedDatabase();
  passwordHash = await argon2.hash(password, { type: argon2.argon2id });
}, 30_000);
afterAll(async () => { await fixture?.close(); });

async function identity() {
  const db = fixture.db;
  const user = await db.user.create({ data: { email: `${randomUUID()}@example.test`, passwordHash } });
  const sessions = createSessionService(db, 3600);
  const session = await sessions.create(user.id);
  const auth = await sessions.authenticate(session.token);
  if (!auth) throw new Error("Isolated authentication setup failed");
  return { user, sessions, token: session.token, auth };
}
function configured(extra: AccountOptions = {}) {
  const at = new Date();
  const facts: AccountPauseFacts = {
    sourceReference: "ISOLATED_PERSISTED_FACTS_NOT_A_REAL_BILLING_SOURCE", version: "v1",
    validUntil: new Date(at.getTime() + 180_000), currentPlan: "ADVANCED",
    currentPeriodEndsAt: new Date(at.getTime() + 86_400_000),
    renewal: { state: "ACTIVE", nextChargeAt: new Date(at.getTime() + 86_400_000), amount: 399,
      currency: "TWD", cancellationPath: "/account/billing/cancel" },
  };
  const options: AccountOptions = { clock: () => at, recoveryLimits: limits, readPauseFacts: async () => facts, ...extra };
  return { service: createAccountService(fixture.db, options), options, at, facts };
}
async function published(ownerId: string) {
  const row = await fixture.db.listing.create({ data: {
    publisherId: ownerId, status: "PUBLISHED", title: "PRIVATE_WORK_CONTENT", moderationStatus: "SUSPENDED",
  } });
  await fixture.db.listingPublication.create({ data: {
    listingId: row.id, publicId: row.publicId, revision: row.revision, snapshot: { title: "public fixture" },
  } });
  return row;
}
async function pauseFixture() {
  const i = await identity(), c = configured();
  const p = await c.service.preview(i.auth, peer), key = randomUUID();
  const input = { expectedRevision: p.preview.accountRevision, previewId: p.preview.id,
    password, confirmed: true, renewalUnchanged: true };
  const result = await c.service.pause(i.auth, key, input, peer);
  return { ...i, ...c, key, input, result };
}
function app(options: AccountOptions = {}) {
  const result = express();
  result.use(express.json());
  result.use("/api/v1/account", createAccountRouter(fixture.db, options));
  result.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ error: { code: "INTERNAL_ERROR" } });
  });
  return result;
}

test("default account routes expose unavailable capabilities, not fabricated billing or recovery", async () => {
  const i = await identity(), http = app();
  const status = await request(http).get("/api/v1/account/").set("Authorization", `Bearer ${i.token}`).expect(200);
  expect(status.headers["cache-control"]).toBe("no-store");
  expect(status.body.data).toMatchObject({ account: { state: "ACTIVE", revision: 1 }, capabilities: {
    pausePreview: false, passwordRecovery: false, deletion: false, renewalCancellation: false,
  } });
  await request(http).post("/api/v1/account/pause/preview").set("Authorization", `Bearer ${i.token}`).send({}).expect(503);
  await request(http).post("/api/v1/account/recovery/status").send({ email: i.user.email, password }).expect(503);
  expect(await fixture.db.accountLifecycleEvent.count({ where: { userId: i.user.id } })).toBe(0);
});

test("pause requires trusted renewal facts and explicit scoped confirmation; HTTP cannot supply them", async () => {
  const i = await identity(), { options } = configured();
  const unavailable = createAccountService(fixture.db, { recoveryLimits: limits });
  await expect(unavailable.preview(i.auth, peer)).rejects.toMatchObject({ code: "ACCOUNT_BILLING_UNAVAILABLE" });
  const http = app(options);
  await request(http).post("/api/v1/account/pause/preview").set("Authorization", `Bearer ${i.token}`)
    .send({ userId: i.user.id, currentPlan: "FREE" }).expect(400);
  const p = await request(http).post("/api/v1/account/pause/preview").set("Authorization", `Bearer ${i.token}`).send({}).expect(200);
  expect(p.body.data.preview).toMatchObject({ currentRights: { plan: "ADVANCED", timeContinues: true },
    renewal: { state: "ACTIVE", amount: 399, cancellationPath: "/account/billing/cancel" }, renewalWillBeCancelled: false });
  const value = { expectedRevision: 1, previewId: p.body.data.preview.id, password, confirmed: true, renewalUnchanged: true };
  for (const body of [{ ...value, confirmed: false }, { ...value, renewalUnchanged: false }, { ...value, userId: randomUUID() }]) {
    await request(http).post("/api/v1/account/pause").set("Authorization", `Bearer ${i.token}`)
      .set("Idempotency-Key", randomUUID()).send(body).expect(400);
  }
  expect((await fixture.db.user.findUniqueOrThrow({ where: { id: i.user.id } })).isActive).toBe(true);
});

test("multiple public listings archive atomically with distinct events; other owners and private content survive", async () => {
  const i = await identity(), other = await identity(), c = configured(), db = fixture.db;
  const a = await published(i.user.id), b = await published(i.user.id), foreign = await published(other.user.id);
  const draft = await db.listing.create({ data: { publisherId: i.user.id, status: "DRAFT", title: "saved draft" } });
  const secondSession = await i.sessions.create(i.user.id);
  const period = await db.entitlementPeriod.create({ data: { userId: i.user.id, plan: "ADVANCED", source: "PURCHASE",
    sourceReference: randomUUID(), startsAt: c.at, endsAt: c.facts.currentPeriodEndsAt!, confirmedAt: c.at } });
  const p = await c.service.preview(i.auth, peer);
  const result = await c.service.pause(i.auth, randomUUID(), { expectedRevision: 1, previewId: p.preview.id,
    password, confirmed: true, renewalUnchanged: true }, peer);
  expect(result).toMatchObject({ account: { state: "SELF_PAUSED", revision: 2 },
    operation: { archivedListings: 2, revokedSessions: 2 }, renewalChanged: false, contentAutomaticallyPublished: false });
  for (const row of [a, b]) {
    expect(await db.listing.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ status: "ARCHIVED",
      revision: row.revision + 1, moderationStatus: "SUSPENDED", title: row.title });
    expect(await db.listingPublication.findUnique({ where: { listingId: row.id } })).toBeNull();
  }
  const events = await db.contentEvent.findMany({ where: { listingId: { in: [a.id, b.id] }, type: "ACCOUNT_SELF_PAUSE" } });
  expect(events).toHaveLength(2);
  expect(new Set(events.map(x => x.operationId)).size).toBe(2);
  expect(await db.listing.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: "DRAFT", revision: draft.revision });
  expect(await db.listing.findUniqueOrThrow({ where: { id: foreign.id } })).toMatchObject({ status: "PUBLISHED" });
  expect(await db.entitlementPeriod.findUniqueOrThrow({ where: { id: period.id } })).toEqual(period);
  expect(await i.sessions.authenticate(i.token)).toBeNull();
  expect(await i.sessions.authenticate(secondSession.token)).toBeNull();
  const trail = JSON.stringify(await db.accountLifecycleEvent.findMany({ where: { userId: i.user.id } }));
  expect(trail).not.toContain(password); expect(trail).not.toContain(passwordHash); expect(trail).not.toContain(a.title);
});

test("lost pause response is recoverable by original operation key after all sessions are revoked", async () => {
  const f = await pauseFixture(), http = app(f.options);
  await request(http).get("/api/v1/account/").set("Authorization", `Bearer ${f.token}`).expect(401);
  const lookup = { email: f.user.email, password, operationKey: f.key.toUpperCase(), operationType: "SELF_PAUSE" };
  const response = await request(http).post("/api/v1/account/recovery/status").send(lookup).expect(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body.data).toMatchObject({ canResume: true, account: { state: "SELF_PAUSED", revision: 2 },
    operation: { id: f.result.operation.id, type: "SELF_PAUSE" }, nextAction: "CONFIRM_SELF_RESUME" });
  for (const body of [{ ...lookup, operationType: undefined }, { ...lookup, operationId: f.result.operation.id }]) {
    await request(http).post("/api/v1/account/recovery/status").send(body).expect(400);
  }
  const foreign = await identity();
  await request(http).post("/api/v1/account/recovery/status").send({ ...lookup, email: foreign.user.email }).expect(404);
});

test("wrong and unknown-account recovery credentials fail uniformly, without revealing a pause receipt", async () => {
  const f = await pauseFixture(), http = app(f.options);
  const a = await request(http).post("/api/v1/account/recovery/status").send({ email: f.user.email, password: "wrong" }).expect(401);
  const b = await request(http).post("/api/v1/account/recovery/status").send({ email: "not-created@example.test", password: "wrong" }).expect(401);
  expect(a.body).toEqual(b.body);
  expect(JSON.stringify(a.body)).not.toContain(f.result.operation.id);
});

test("revision, source, listing and confirmation-session changes invalidate a pause preview before any writes", async () => {
  const i = await identity(), c = configured();
  const row = await published(i.user.id), p = await c.service.preview(i.auth, peer);
  const input = { expectedRevision: 1, previewId: p.preview.id, password, confirmed: true, renewalUnchanged: true };
  await expect(c.service.pause(i.auth, randomUUID(), { ...input, password: "wrong" }, peer)).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
  await expect(c.service.pause(i.auth, randomUUID(), { ...input, expectedRevision: 2 }, peer)).rejects.toMatchObject({ code: "ACCOUNT_REVISION_CONFLICT" });
  const token = await i.sessions.create(i.user.id), otherAuth = (await i.sessions.authenticate(token.token))!;
  await expect(c.service.pause(otherAuth, randomUUID(), input, peer)).rejects.toMatchObject({ code: "ACCOUNT_PREVIEW_STALE" });
  c.facts.version = "changed-source";
  await expect(c.service.pause(i.auth, randomUUID(), input, peer)).rejects.toMatchObject({ code: "ACCOUNT_PREVIEW_STALE" });
  c.facts.version = "v1";
  await fixture.db.listing.update({ where: { id: row.id }, data: { revision: { increment: 1 } } });
  await expect(c.service.pause(i.auth, randomUUID(), input, peer)).rejects.toMatchObject({ code: "ACCOUNT_PREVIEW_STALE" });
  expect((await fixture.db.user.findUniqueOrThrow({ where: { id: i.user.id } })).isActive).toBe(true);
  expect((await fixture.db.listing.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("PUBLISHED");
});

test("an expired preview and a stale billing snapshot cannot authorize pausing", async () => {
  const i = await identity(), c = configured(), p = await c.service.preview(i.auth, peer);
  c.at.setTime(c.at.getTime() + limits.previewTtlMs);
  await expect(c.service.pause(i.auth, randomUUID(), { expectedRevision: 1, previewId: p.preview.id,
    password, confirmed: true, renewalUnchanged: true }, peer)).rejects.toMatchObject({ code: "ACCOUNT_PREVIEW_STALE" });
  c.facts.validUntil = new Date(c.at);
  await expect(c.service.preview(i.auth, peer)).rejects.toMatchObject({ code: "ACCOUNT_BILLING_UNAVAILABLE" });
});

test("a failure during archiving rolls back content, publications, sessions and lifecycle writes", async () => {
  const i = await identity(), c = configured(), row = await published(i.user.id), db = fixture.db;
  const p = await c.service.preview(i.auth, peer);
  await db.$executeRawUnsafe(`CREATE FUNCTION fail_account_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'isolated account failure'; END $$`);
  await db.$executeRawUnsafe(`CREATE TRIGGER fail_account_event BEFORE INSERT ON "ContentEvent" FOR EACH ROW EXECUTE FUNCTION fail_account_event()`);
  try {
    await expect(c.service.pause(i.auth, randomUUID(), { expectedRevision: 1, previewId: p.preview.id,
      password, confirmed: true, renewalUnchanged: true }, peer)).rejects.toThrow();
    expect((await db.user.findUniqueOrThrow({ where: { id: i.user.id } })).isActive).toBe(true);
    expect((await db.listing.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("PUBLISHED");
    expect(await db.listingPublication.findUnique({ where: { listingId: row.id } })).not.toBeNull();
    expect(await i.sessions.authenticate(i.token)).not.toBeNull();
    expect(await db.accountLifecycleEvent.count({ where: { userId: i.user.id, action: "SELF_PAUSE" } })).toBe(0);
  } finally {
    await db.$executeRawUnsafe(`DROP TRIGGER fail_account_event ON "ContentEvent"`);
    await db.$executeRawUnsafe(`DROP FUNCTION fail_account_event()`);
  }
});

test("resume is confirmed, concurrent-idempotent and never republishes or restores old sessions", async () => {
  const i = await identity(), c = configured(), row = await published(i.user.id), p = await c.service.preview(i.auth, peer);
  await c.service.pause(i.auth, randomUUID(), { expectedRevision: 1, previewId: p.preview.id, password, confirmed: true, renewalUnchanged: true }, peer);
  const key = randomUUID(), body = { email: i.user.email, password, expectedRevision: 2, confirmed: true };
  const [a, b] = await Promise.all([c.service.resume(key, body, peer), c.service.resume(key, body, peer)]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({ account: { state: "ACTIVE", revision: 3 }, renewalChanged: false,
    contentAutomaticallyPublished: false, nextAction: "SIGN_IN" });
  expect(await fixture.db.accountLifecycleEvent.count({ where: { userId: i.user.id, action: "SELF_RESUME" } })).toBe(1);
  expect((await fixture.db.listing.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("ARCHIVED");
  expect(await fixture.db.listingPublication.findUnique({ where: { listingId: row.id } })).toBeNull();
  expect(await i.sessions.authenticate(i.token)).toBeNull();
  expect(await i.sessions.create(i.user.id)).toHaveProperty("token");
  await expect(c.service.resume(key, { ...body, expectedRevision: 3 }, peer)).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
  // An old successful receipt never lifts a later administrative restriction.
  await fixture.db.user.update({ where: { id: i.user.id }, data: { accountState: "RESTRICTED", isActive: false } });
  expect(await c.service.resume(key, body, peer)).toMatchObject({ account: { state: "RESTRICTED" }, nextAction: "ACCOUNT_SUPPORT_REQUIRED" });
});

test("legacy disabled, administrator-restricted and inconsistent paused accounts cannot self-restore", async () => {
  const i = await identity(), c = configured();
  for (const state of ["ACTIVE", "RESTRICTED", "SELF_PAUSED"] as const) {
    await fixture.db.user.update({ where: { id: i.user.id }, data: { accountState: state, isActive: false,
      selfPausedAt: state === "SELF_PAUSED" ? new Date() : null } });
    await expect(c.service.resume(randomUUID(), { email: i.user.email, password, expectedRevision: 1, confirmed: true }, peer))
      .rejects.toMatchObject({ code: "ACCOUNT_RECOVERY_NOT_ALLOWED" });
  }
});

test.each(["NONE", "CANCELLED"] as const)("pause and resume never create or restart a %s renewal", async state => {
  const i = await identity(), c = configured();
  c.facts.currentPlan = "FREE";
  c.facts.currentPeriodEndsAt = null;
  c.facts.renewal = { state };
  const before = structuredClone(c.facts), p = await c.service.preview(i.auth, peer);
  expect(p.preview.renewal).toEqual({ state });
  await c.service.pause(i.auth, randomUUID(), { expectedRevision: 1, previewId: p.preview.id,
    password, confirmed: true, renewalUnchanged: true }, peer);
  const resumed = await c.service.resume(randomUUID(), { email: i.user.email, password, expectedRevision: 2, confirmed: true }, peer);
  expect(resumed).toMatchObject({ renewalChanged: false, account: { state: "ACTIVE" } });
  expect(c.facts).toEqual(before);
});

test("resume rejects stale revisions, unconfirmed bodies and inconsistent public projections", async () => {
  const f = await pauseFixture();
  await expect(f.service.resume(randomUUID(), { email: f.user.email, password, expectedRevision: 1, confirmed: true }, peer))
    .rejects.toMatchObject({ code: "ACCOUNT_REVISION_CONFLICT" });
  await request(app(f.options)).post("/api/v1/account/resume").set("Idempotency-Key", randomUUID())
    .send({ email: f.user.email, password, expectedRevision: 2, confirmed: false }).expect(400);
  await published(f.user.id);
  await expect(f.service.resume(randomUUID(), { email: f.user.email, password, expectedRevision: 2, confirmed: true }, peer))
    .rejects.toMatchObject({ code: "ACCOUNT_RECOVERY_REVIEW_REQUIRED" });
  expect((await fixture.db.user.findUniqueOrThrow({ where: { id: f.user.id } })).isActive).toBe(false);
});

test("recovery limiting protects both account and peer buckets and never evicts live protection", () => {
  const now = new Date(), limit = createAccountRecoveryLimiter({ ...limits, maxAttempts: 1, maxKeys: 3 }, () => now);
  expect(limit.consume("peer-a", "one@example.test")).toBe(true);
  expect(limit.consume("peer-b", "ONE@example.test")).toBe(false);
  expect(limit.consume("peer-a", "two@example.test")).toBe(false);
  now.setTime(now.getTime() + limits.windowMs);
  expect(limit.consume("peer-a", "one@example.test")).toBe(true);
  expect(() => createAccountRecoveryLimiter({ ...limits, previewTtlMs: 0 }, () => now)).toThrow();
});
