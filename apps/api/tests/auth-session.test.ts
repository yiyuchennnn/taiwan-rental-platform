import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { seedAdministrativeData } from "../prisma/seed-data.js";
import express from "express";
import request from "supertest";
import { Client } from "pg";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { beforeAll, afterAll, expect, test } from "vitest";
import { createAuthRouter } from "../src/modules/auth/auth.router-factory.js";
import { createAuthService } from "../src/modules/auth/auth.service.js";
import { createSessionService, sessionLifetimeSeconds } from "../src/modules/auth/session.service.js";
import { requireAuth } from "../src/modules/auth/require-auth.js";
import { requireListingOwner } from "../src/modules/listings/require-listing-owner.js";
import { createDraftRouter } from "../src/modules/listings/draft.routes.js";
import { createDraftService } from "../src/modules/listings/draft.service.js";
import { resolveCurrentEntitlement } from "../src/modules/entitlements/entitlement.service.js";
import { planCatalog } from "../src/modules/entitlements/plan-catalog.js";
import { parseStagingConnection, resetPublisherPassword, stagingDatabaseName } from "../scripts/reset-staging-publisher-password.js";
import { clearStagingTestAccount } from "../scripts/delete-staging-test-account.js";

// Dedicated disposable Unix-socket cluster. Never read .env or DATABASE_URL.
const root = mkdtempSync(join(tmpdir(), "rental-auth-"));
let started = false;
let orm: PrismaClient;
const app = express();
const password = "TestOnlyPassword123!";
let ownerId: string;
let otherId: string;
let listingId: string;
let ownerToken: string;
let otherToken: string;
const run = (name: string, args: string[]) => execFileSync(name, args, { stdio: "pipe" });

async function migrate(db: Client) {
  const migrations = fileURLToPath(new URL("../prisma/migrations/", import.meta.url));
  for (const dir of readdirSync(migrations).filter(name => /^\d/.test(name)).sort()) {
    await db.query(readFileSync(join(migrations, dir, "migration.sql"), "utf8"));
  }
}

beforeAll(async () => {
  run("initdb", ["-D", join(root, "pg"), "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8"]);
  run("pg_ctl", ["-D", join(root, "pg"), "-l", join(root, "server.log"), "-o", `-F -k ${root} -c listen_addresses=''`, "-w", "start"]);
  started = true;
  const db = new Client({ host: root, database: "postgres", user: "postgres" });
  await db.connect();
  try { await migrate(db); }
  finally { await db.end(); }
  orm = new PrismaClient({ adapter: new PrismaPg({ host: root, database: "postgres", user: "postgres" }) });
  await orm.city.createMany({ data: [{ code: "66", name: "測試臺中" }, { code: "63", name: "測試臺北" }] });
  await orm.district.createMany({ data: [
    { cityCode: "66", code: "01", name: "測試中區" }, { cityCode: "66", code: "02", name: "測試東區" },
    { cityCode: "63", code: "01", name: "測試北區" },
  ] });
  app.use(express.json());
  app.use("/api/v1/auth", createAuthRouter(orm, 3600));
  app.use("/api/v1/drafts", createDraftRouter(orm, undefined, true));
  // Explicit test-only policy fixtures. Never wire these into the production app.
  app.use("/test/drafts", createDraftRouter(orm, async () => ({ draftLimit: 1, archiveCreation: "ALLOWED" }), true));
  app.use("/test/blocked-drafts", createDraftRouter(orm, async () => ({ draftLimit: -1 }), true));
  app.use("/test/unresolved-drafts", createDraftRouter(orm, async () => ({ draftLimit: Number.NaN }), true));
  // Test-only integration route exercises the actual middleware, not a shipped API.
  app.get("/test/listings/:id", requireAuth(createSessionService(orm, 3600)), requireListingOwner(orm), (_req, res) => res.json({ id: res.locals.listingId }));
  ownerId = (await request(app).post("/api/v1/auth/register").send({ email: "owner@example.test", password, role: "ADMIN" }).expect(201)).body.data.user.id;
  otherId = (await request(app).post("/api/v1/auth/register").send({ email: "other@example.test", password }).expect(201)).body.data.user.id;
  const listing = await orm.listing.create({ data: { publisherId: ownerId } });
  listingId = listing.id;
  ownerToken = (await request(app).post("/api/v1/auth/login").send({ email: "owner@example.test", password }).expect(200)).body.data.accessToken;
  otherToken = (await request(app).post("/api/v1/auth/login").send({ email: "other@example.test", password }).expect(200)).body.data.accessToken;
}, 30000);

afterAll(async () => {
  try { if (orm) await orm.$disconnect(); }
  finally {
    if (started) run("pg_ctl", ["-D", join(root, "pg"), "-m", "immediate", "-w", "stop"]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("login issues opaque credentials and persists only the digest", async () => {
  const result = await request(app).post("/api/v1/auth/login").send({ email: "owner@example.test", password }).expect(200);
  const { accessToken, user, expiresAt } = result.body.data;
  expect(accessToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(user.role).toBe("RENTER");
  expect(user).not.toHaveProperty("passwordHash");
  expect(result.body.data).not.toHaveProperty("tokenHash");
  expect(result.headers["cache-control"]).toBe("no-store");
  expect(result.headers["set-cookie"]).toBeUndefined();
  const stored = await orm.authSession.findUniqueOrThrow({ where: { tokenHash: createHash("sha256").update(accessToken).digest("hex") } });
  expect(stored.tokenHash).not.toBe(accessToken);
  expect(stored.expiresAt.toISOString()).toBe(expiresAt);
  expect(stored.expiresAt.getTime() - stored.createdAt.getTime()).toBe(3600000);
});
test("bearer identity is server-derived and ignores forged identity fields", async () => {
  const response = await request(app).get(`/api/v1/auth/me?userId=${otherId}`).set("X-User-Id", otherId).set("Authorization", `Bearer ${ownerToken}`).expect(200);
  expect(response.body.data.user.id).toBe(ownerId);
  expect(response.body.data.user).not.toHaveProperty("isActive");
});
test.each(["", "Bearer invalid", "Basic abc"])("rejects missing or malformed credential %s", async authorization => {
  await request(app).get("/api/v1/auth/me").set("Authorization", authorization).set("X-User-Id", ownerId).expect(401);
});
test("a well-formed invented token is not authenticated", async () => {
  await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${"A".repeat(43)}`).expect(401);
});
test("wrong password and unknown email do not create sessions", async () => {
  const before = await orm.authSession.count();
  for (const email of ["owner@example.test", "unknown@example.test"]) {
    await request(app).post("/api/v1/auth/login").send({ email, password: "wrong" }).expect(401);
  }
  expect(await orm.authSession.count()).toBe(before);
});

test("staging reset accepts only the matching Render database and validates TLS", () => {
  const id = "dpg-isolated-a";
  const url = `postgresql://demo:example%40only@${id}.oregon-postgres.render.com/${stagingDatabaseName}`;
  expect(parseStagingConnection(id, `${url}?sslmode=require`)).toMatchObject({
    host: `${id}.oregon-postgres.render.com`, password: "example@only", database: stagingDatabaseName,
    ssl: { rejectUnauthorized: true, servername: `${id}.oregon-postgres.render.com` },
  });
  for (const invalid of [url.replace(id, "dpg-elsewhere-a"), url.replace(stagingDatabaseName, "production"),
    url.replace(".render.com", ".render.com.example.invalid"), `${url}?sslmode=disable`]) {
    expect(() => parseStagingConnection(id, invalid)).toThrow(/External Database URL/);
  }
});

test("staging operator commands run when invoked through a temporary path alias", () => {
  const alias = join(root, "checkout-alias");
  symlinkSync(fileURLToPath(new URL("../../../", import.meta.url)), alias);
  const fields = ["dpg-synthetic-a", "invalid-database-url", "isolated-test@example.test"];
  const commands = [
    { file: "delete-staging-test-account.ts", args: ["preview", "123"], input: fields },
    { file: "reset-staging-publisher-password.ts", args: [], input: [...fields, "123", password, password] },
  ];
  for (const item of commands) {
    const result = spawnSync(process.execPath, ["--import", "tsx", join(alias, "apps/api/scripts", item.file), ...item.args], {
      input: [...item.input, ""].join("\0"), encoding: "utf8", timeout: 5000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("[連線網址]");
    expect(result.stdout).toBe("");
  }
});

test("staging recovery preserves the original draft and a separate confirmed purge releases a disposable email", async () => {
  const pg = { host: root, user: "postgres" };
  const admin = new Client({ ...pg, database: "postgres" });
  await admin.connect();
  try { await admin.query(`CREATE DATABASE ${stagingDatabaseName}`); }
  finally { await admin.end(); }
  const connection = { ...pg, database: stagingDatabaseName };
  const db = new Client(connection);
  await db.connect();
  const prisma = new PrismaClient({ adapter: new PrismaPg(connection) });
  try {
    await migrate(db);
    const members = express();
    members.use(express.json());
    members.use("/auth", createAuthRouter(prisma, 3600));
    const http = request(members);
    const original = { email: "isolated-reset@example.test", password };
    const other = { email: "another-reset@example.test", password };
    const owner = (await http.post("/auth/register").send(original).expect(201)).body.data.user;
    await http.post("/auth/register").send(other).expect(201);
    const draft = await prisma.listing.create({ data: { title: "123", publisherId: owner.id, revision: 5 } });
    const loginToken = async (credentials: typeof original) =>
      (await http.post("/auth/login").send(credentials).expect(200)).body.data.accessToken as string;
    const oldToken = await loginToken(original);
    const foreignToken = await loginToken(other);
    const { checkedPasswordHash } = await createAuthService(prisma).loginUser(original);
    const reset = { email: original.email, draftTitle: draft.title!, password: "ReplacementTestOnly123!" };

    await expect(resetPublisherPassword(db, { ...reset, email: other.email })).rejects.toThrow(/找不到這個草稿/);
    await http.get("/auth/me").set("Authorization", `Bearer ${oldToken}`).expect(200);
    expect(await resetPublisherPassword(db, reset)).toEqual({ revokedSessions: 1 });
    await http.post("/auth/login").send(original).expect(401);
    await expect(createSessionService(prisma, 3600).create(owner.id, checkedPasswordHash)).rejects.toThrow();
    await http.get("/auth/me").set("Authorization", `Bearer ${oldToken}`).expect(401);
    await http.get("/auth/me").set("Authorization", `Bearer ${foreignToken}`).expect(200);
    const newToken = await loginToken({ ...original, password: reset.password });
    const signedIn = await http.get("/auth/me").set("Authorization", `Bearer ${newToken}`).expect(200);
    expect(signedIn.body.data.user).toEqual(owner);
    expect(await prisma.listing.findUniqueOrThrow({ where: { id: draft.id } })).toEqual(draft);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: owner.id } })).accountRevision).toBe(1);

    const picture = await prisma.listingMedia.create({ data: { listingId: draft.id, url: "private:isolated-photo" } });
    await expect(clearStagingTestAccount(db, original.email, "123")).rejects.toThrow(/房源照片引用/);
    await expect(clearStagingTestAccount(db, original.email, "")).rejects.toThrow(/房源照片引用/);
    await prisma.listingMedia.delete({ where: { id: picture.id } });
    await expect(clearStagingTestAccount(db, original.email, "different-title")).rejects.toThrow(/找不到指定草稿/);
    const preview = await clearStagingTestAccount(db, original.email, "123");
    expect(preview).toMatchObject({ drafts: 1, deleted: false });
    expect(preview.receipt).toMatch(/^[a-f0-9]{64}$/);
    await http.get("/auth/me").set("Authorization", `Bearer ${newToken}`).expect(200);
    await prisma.listing.update({ where: { id: draft.id }, data: { revision: { increment: 1 } } });
    await expect(clearStagingTestAccount(db, original.email, "123", preview.receipt)).rejects.toThrow(/草稿已變更/);

    const current = await clearStagingTestAccount(db, original.email, "123");
    expect(await clearStagingTestAccount(db, original.email, "123", current.receipt)).toEqual({ drafts: 1, deleted: true });
    expect(await prisma.listing.findUnique({ where: { id: draft.id } })).toBeNull();
    await http.get("/auth/me").set("Authorization", `Bearer ${newToken}`).expect(401);
    await http.get("/auth/me").set("Authorization", `Bearer ${foreignToken}`).expect(200);
    const replacement = (await http.post("/auth/register").send(original).expect(201)).body.data.user;
    expect(replacement.id).not.toBe(owner.id);
    expect(await prisma.listing.count({ where: { publisherId: replacement.id } })).toBe(0);
    await prisma.listing.create({ data: { title: "123", publisherId: replacement.id } });
    await expect(clearStagingTestAccount(db, original.email, "123", current.receipt)).rejects.toThrow(/帳號或草稿已變更/);

    const empty = { email: "no-staging-drafts@example.test", password };
    const emptyMember = (await http.post("/auth/register").send(empty).expect(201)).body.data.user;
    const emptyPlan = await clearStagingTestAccount(db, empty.email, "");
    expect(emptyPlan).toMatchObject({ drafts: 0, deleted: false });
    expect(emptyPlan.receipt).toMatch(/^[a-f0-9]{64}$/);
    expect(await clearStagingTestAccount(db, empty.email, "", emptyPlan.receipt)).toEqual({ drafts: 0, deleted: true });
    const newMember = (await http.post("/auth/register").send(empty).expect(201)).body.data.user;
    expect(newMember.id).not.toBe(emptyMember.id);
  } finally {
    try { await prisma.$disconnect(); }
    finally { await db.end(); }
  }
}, 30_000);
test("logout revokes the current token without logging out other sessions", async () => {
  const fresh = (await request(app).post("/api/v1/auth/login").send({ email: "owner@example.test", password }).expect(200)).body.data.accessToken;
  await request(app).post("/api/v1/auth/logout").set("Authorization", `Bearer ${fresh}`).expect(204);
  await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${fresh}`).expect(401);
  await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${ownerToken}`).expect(200);
});
test("expired session is refused", async () => {
  const session = await createSessionService(orm, 3600).create(ownerId);
  await orm.authSession.update({ where: { tokenHash: createHash("sha256").update(session.token).digest("hex") },
    data: { createdAt: new Date(Date.now() - 120000), expiresAt: new Date(Date.now() - 60000) } });
  await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${session.token}`).expect(401);
});
test("disabled accounts cannot log in or use previously issued sessions", async () => {
  await orm.user.update({ where: { id: otherId }, data: { isActive: false } });
  try {
    await request(app).post("/api/v1/auth/login").send({ email: "other@example.test", password }).expect(401);
    await request(app).get("/api/v1/auth/me").set("Authorization", `Bearer ${otherToken}`).expect(401);
    await expect(createSessionService(orm, 3600).create(otherId)).rejects.toThrow();
  } finally { await orm.user.update({ where: { id: otherId }, data: { isActive: true } }); }
});
test("only the authenticated publisher can access the listing gate", async () => {
  await request(app).get(`/test/listings/${listingId}`).set("Authorization", `Bearer ${ownerToken}`).expect(200);
  const foreign = await request(app).get(`/test/listings/${listingId}?publisherId=${ownerId}`).set("X-User-Id", ownerId).set("Authorization", `Bearer ${otherToken}`).expect(404);
  const missing = await request(app).get("/test/listings/nonexistent").set("Authorization", `Bearer ${otherToken}`).expect(404);
  expect(foreign.body).toEqual(missing.body);
  await request(app).get(`/test/listings/${listingId}`).expect(401);
});
test("admin role alone does not grant management over another publisher's listing", async () => {
  await orm.user.update({ where: { id: otherId }, data: { role: "ADMIN" } });
  try { await request(app).get(`/test/listings/${listingId}`).set("Authorization", `Bearer ${otherToken}`).expect(404); }
  finally { await orm.user.update({ where: { id: otherId }, data: { role: "RENTER" } }); }
});
test("invalid input returns a field error and lifetime configuration fails closed", async () => {
  await request(app).post("/api/v1/auth/login").send({}).expect(400);
  expect(sessionLifetimeSeconds("3600")).toBe(3600);
  for (const invalid of ["", "-1", "0", "NaN", "1.5", "99999999999999999999"]) {
    expect(() => sessionLifetimeSeconds(invalid)).toThrow();
  }
});

async function draftIdentity() {
  const user = await orm.user.create({ data: { email: `${randomUUID()}@example.test` } });
  const sessions = createSessionService(orm, 3600);
  const { token } = await sessions.create(user.id);
  const auth = await sessions.authenticate(token);
  if (!auth) throw new Error("Test authentication failed");
  return { user, token, auth };
}

test("incomplete draft creation uses server identity and requires no publication fields", async () => {
  const { token, user } = await draftIdentity();
  const response = await request(app).post("/test/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(201);
  expect(response.body.data.draft).toMatchObject({ title: null, rent: null, rentalType: null, status: "DRAFT" });
  expect(response.body.data.draft).not.toHaveProperty("publisherId");
  const saved = await orm.listing.findUniqueOrThrow({ where: { id: response.body.data.draft.id } });
  expect(saved.publisherId).toBe(user.id);
  expect(saved.propertyId).toBeNull();
});
test("default creation is unavailable without real entitlements and does not guess everyone is free", async () => {
  const { token, user } = await draftIdentity();
  const response = await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(503);
  expect(response.body.error.code).toBe("DRAFT_ENTITLEMENTS_UNAVAILABLE");
  expect(await orm.listing.count({ where: { publisherId: user.id } })).toBe(0);
});
test("concurrent creation cannot consume the last quota twice", async () => {
  const { token, user } = await draftIdentity();
  const create = () => request(app).post("/test/drafts").set("Authorization", `Bearer ${token}`).send({ title: "draft" });
  const results = await Promise.all([create(), create()]);
  expect(results.map(result => result.status).sort()).toEqual([201, 409]);
  expect(await orm.listing.count({ where: { publisherId: user.id } })).toBe(1);
});
test("invalid trusted quota facts cannot silently allow creation", async () => {
  const { token, user } = await draftIdentity();
  await request(app).post("/test/blocked-drafts").set("Authorization", `Bearer ${token}`).send({}).expect(503);
  await request(app).post("/test/unresolved-drafts").set("Authorization", `Bearer ${token}`).send({}).expect(503);
  expect(await orm.listing.count({ where: { publisherId: user.id } })).toBe(0);
});
test("PATCH preserves omitted fields, false and explicit null without forcing completeness", async () => {
  const { token, user } = await draftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, title: "retain", description: "old", rent: 12000, areaType: "legacy" } });
  const response = await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`)
    .send({ description: null, rent: 1, hasElevator: false }).expect(200);
  expect(response.body.data.draft).toMatchObject({ title: "retain", description: null, rent: 1, hasElevator: false });
  expect(response.body.data.draft.areaType).toBe("legacy");
  expect((await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).areaType).toBe("legacy");
  await request(app).get(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).expect(200);
});
test.each(["publisherId", "status", "role", "propertyId", "firstPublishedAt", "exactAddressConsentAt", "equipmentConfirmedAt", "plan"])("rejects protected or unsupported field %s", async field => {
  await request(app).patch(`/api/v1/drafts/${listingId}`).set("Authorization", `Bearer ${ownerToken}`).send({ [field]: "forged" }).expect(400);
});
test("foreign draft and missing draft produce the same response and cannot be changed", async () => {
  const foreign = await request(app).patch(`/api/v1/drafts/${listingId}`).set("Authorization", `Bearer ${otherToken}`).send({ title: "overwrite" }).expect(404);
  const missing = await request(app).get("/api/v1/drafts/nonexistent").set("Authorization", `Bearer ${otherToken}`).expect(404);
  expect(foreign.body).toEqual(missing.body);
  expect((await orm.listing.findUniqueOrThrow({ where: { id: listingId } })).title).toBeNull();
});
test("non-draft records cannot be edited or returned by draft endpoints", async () => {
  const { token, user } = await draftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, status: "ARCHIVED", archiveReason: "MANUAL" } });
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ title: "wrong" }).expect(409);
  await request(app).get(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).expect(409);
});
test("editing existing over-quota drafts does not require a creation entitlement", async () => {
  const { token, user } = await draftIdentity();
  const rows = await Promise.all([1, 2].map(() => orm.listing.create({ data: { publisherId: user.id } })));
  await request(app).patch(`/api/v1/drafts/${rows[0]!.id}`).set("Authorization", `Bearer ${token}`).send({ title: "still editable" }).expect(200);
});
test("revocation after initial authentication prevents the transactional write", async () => {
  const { auth, user } = await draftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id } });
  await createSessionService(orm, 3600).revoke(auth.sessionId);
  await expect(createDraftService(orm).patch(auth, row.id, { title: "must not persist" })).rejects.toMatchObject({ status: 401 });
  expect((await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).title).toBeNull();
});
test("logout serializes with the account lock used by authenticated writes", async () => {
  const { auth, user } = await draftIdentity();
  let release!: () => void, acquired!: () => void;
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const unblock = new Promise<void>(resolve => { release = resolve; });
  const held = orm.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${user.id} FOR UPDATE`;
    acquired(); await unblock;
  });
  await ready;
  let completed = false, blocked = false;
  const logout = createSessionService(orm, 3600).revoke(auth.sessionId).then(() => { completed = true; });
  try {
    for (let i = 0; i < 100 && !completed; i++) {
      const result = await orm.$queryRaw<{ blocked: number }[]>`SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE ${'%SELECT "userId" FROM "AuthSession"%'}`;
      if (result[0]!.blocked > 0) { blocked = true; break; }
      await delay(10);
    }
    expect(blocked).toBe(true); expect(completed).toBe(false);
  } finally { release(); await held; await logout; }
  expect((await orm.authSession.findUniqueOrThrow({ where: { id: auth.sessionId } })).revokedAt).not.toBeNull();
});
test("administrative seed is repeatable and never chooses or resets launch areas", async () => {
  const cities = JSON.parse(readFileSync(fileURLToPath(new URL("../prisma/data/taiwan-districts.json", import.meta.url)), "utf8"));
  expect(await seedAdministrativeData(orm, cities)).toEqual({ cities: 22, districts: 368 });
  const codes = cities.map((city: { code: string }) => city.code);
  expect(await orm.city.count({ where: { code: { in: codes }, isEnabled: true } })).toBe(0);
  const selected = codes[0]!;
  await orm.city.update({ where: { code: selected }, data: { isEnabled: true } });
  await seedAdministrativeData(orm, cities);
  expect((await orm.city.findUniqueOrThrow({ where: { code: selected } })).isEnabled).toBe(true);
  expect(await orm.city.count({ where: { code: { in: codes } } })).toBe(22);
  const invalid = structuredClone(cities); invalid[0].districts.push(invalid[0].districts[0]);
  await expect(seedAdministrativeData(orm, invalid)).rejects.toThrow("Duplicate administrative data");
});
test("ownership and state are checked in the write transaction rather than trusting a previous gate", async () => {
  const { auth, user } = await draftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id } });
  await orm.listing.update({ where: { id: row.id }, data: { publisherId: otherId } });
  await expect(createDraftService(orm).patch(auth, row.id, { title: "no" })).rejects.toMatchObject({ status: 404 });
});
test("mode changes clear stale values while incomplete choices remain saveable", async () => {
  const { token, user } = await draftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, depositMode: "FIXED", deposit: 12000, occupancyMode: "DATE", availableFrom: new Date("2026-12-01") } });
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ depositMode: "MONTHS", occupancyMode: "IMMEDIATE" }).expect(200);
  const saved = await orm.listing.findUniqueOrThrow({ where: { id: row.id } });
  expect(saved.deposit).toBeNull(); expect(saved.depositMonths).toBeNull(); expect(saved.availableFrom).toBeNull();
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ deposit: 50 }).expect(400);
});
test("invalid precision or contradictions roll back the entire patch", async () => {
  const { token, user } = await draftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, title: "retain", balconyMode: "NONE" } });
  for (const patch of [{ title: "lost", areaPings: 0.00001 }, { title: "lost", sharedSpaces: ["BALCONY"] }]) {
    await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send(patch).expect(400);
  }
  expect((await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).title).toBe("retain");
});

test("concurrent partial edits preserve unrelated fields instead of replacing the whole draft", async () => {
  const { token, user } = await draftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, title: "old", description: "old" } });
  const results = await Promise.all([
    request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ title: "new title" }),
    request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ description: "new description" }),
  ]);
  expect(results.map(result => result.status)).toEqual([200, 200]);
  expect(await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ title: "new title", description: "new description" });
});

test("changing floor or balcony mode does not invent new answers from the previous mode", async () => {
  const { token, user } = await draftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, floorMode: "SINGLE", floorFrom: 2, balconyMode: "NONE", balconies: 0 } });
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`)
    .send({ floorMode: "RANGE", balconyMode: "PRIVATE" }).expect(200);
  expect(await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ floorMode: "RANGE", floorFrom: null, floorTo: null, balconyMode: "PRIVATE", balconies: null });
});

test("registered accounts have a server-recorded free baseline, legacy missing records stay unknown", async () => {
  const free = await resolveCurrentEntitlement(orm, ownerId);
  expect(free).toMatchObject({ status: "READY", plan: "FREE", quotas: { draftListings: 3 } });
  const { user } = await draftIdentity();
  expect(await resolveCurrentEntitlement(orm, user.id)).toMatchObject({ status: "UNAVAILABLE", reason: "ACCOUNT_NOT_RECONCILED" });
});

async function entitlementFixture() {
  const { user } = await draftIdentity();
  await orm.entitlementAccount.create({ data: { userId: user.id, provenance: "TEST_FIXTURE", verifiedAt: new Date("2026-01-01") } });
  return user.id;
}
const evaluation = new Date("2026-11-02T12:00:00.000Z");
const periodFixture = (userId: string) => ({ userId, plan: "BASIC" as const, source: "PURCHASE" as const, sourceReference: randomUUID(),
  startsAt: new Date("2026-11-01"), endsAt: new Date("2026-12-01"), confirmedAt: new Date("2026-11-01") });

test.each(["BASIC", "ADVANCED", "FLAGSHIP"] as const)("confirmed %s facts resolve the exact published quotas", async plan => {
  const userId = await entitlementFixture();
  await orm.entitlementPeriod.create({ data: { ...periodFixture(userId), plan } });
  expect(await resolveCurrentEntitlement(orm, userId, evaluation)).toEqual({ status: "READY", plan, quotas: planCatalog[plan].quotas });
});
test("confirmed gift rights do not require inventing a payment", async () => {
  const userId = await entitlementFixture();
  await orm.entitlementPeriod.create({ data: { ...periodFixture(userId), source: "GIFT" } });
  expect(await resolveCurrentEntitlement(orm, userId, evaluation)).toMatchObject({ status: "READY", plan: "BASIC" });
});
test("period starts are inclusive and ends exclusive; future gifts do not activate early", async () => {
  const userId = await entitlementFixture();
  await orm.entitlementPeriod.create({ data: periodFixture(userId) });
  expect(await resolveCurrentEntitlement(orm, userId, new Date("2026-10-31"))).toMatchObject({ plan: "FREE" });
  expect(await resolveCurrentEntitlement(orm, userId, new Date("2026-11-01"))).toMatchObject({ plan: "BASIC" });
  expect(await resolveCurrentEntitlement(orm, userId, new Date("2026-12-01"))).toMatchObject({ plan: "FREE" });
});
test("unconfirmed active sources do not silently grant paid rights or downgrade to free", async () => {
  const userId = await entitlementFixture();
  await orm.entitlementPeriod.create({ data: { ...periodFixture(userId), confirmedAt: null } });
  expect(await resolveCurrentEntitlement(orm, userId, evaluation)).toMatchObject({ status: "UNAVAILABLE", reason: "SOURCE_NOT_CONFIRMED" });
});
test("different-grade overlap is unresolved; same-grade records never add quotas", async () => {
  const userId = await entitlementFixture();
  await orm.entitlementPeriod.create({ data: periodFixture(userId) });
  await orm.entitlementPeriod.create({ data: { ...periodFixture(userId), source: "GIFT" } });
  expect(await resolveCurrentEntitlement(orm, userId, evaluation)).toMatchObject({ status: "READY", quotas: { draftListings: 30 } });
  await orm.entitlementPeriod.create({ data: { ...periodFixture(userId), plan: "ADVANCED" } });
  expect(await resolveCurrentEntitlement(orm, userId, evaluation)).toMatchObject({ status: "UNAVAILABLE", reason: "OVERLAPPING_DIFFERENT_PLANS" });
});
test("revoking one fact preserves another valid source and duplicate evidence cannot be recorded twice", async () => {
  const userId = await entitlementFixture();
  const source = periodFixture(userId);
  const record = await orm.entitlementPeriod.create({ data: source });
  await expect(orm.entitlementPeriod.create({ data: source })).rejects.toMatchObject({ code: "P2002" });
  await orm.entitlementPeriod.create({ data: { ...periodFixture(userId), source: "GIFT" } });
  await orm.entitlementPeriod.update({ where: { id: record.id }, data: { revokedAt: evaluation } });
  expect(await resolveCurrentEntitlement(orm, userId, evaluation)).toMatchObject({ status: "READY", plan: "BASIC" });
});
test("plan catalog preserves confirmed prices, separate quotas and finite flagship public listings", () => {
  expect(Object.values(planCatalog).map(plan => plan.price)).toEqual([
    { monthly: 0, quarterly: null, yearly: null }, { monthly: 199, quarterly: null, yearly: null },
    { monthly: 399, quarterly: null, yearly: null }, { monthly: 749, quarterly: 1798, yearly: 6292 },
  ]);
  expect(planCatalog.FLAGSHIP.quotas).toEqual({ publicListings: 300, draftListings: 300, archivedListings: 1000, publicArticles: 100, draftArticles: 100, archivedArticles: 300 });
});

async function readyDraftIdentity() {
  const identity = await draftIdentity();
  await orm.entitlementAccount.create({ data: { userId: identity.user.id, provenance: "TEST_FIXTURE", verifiedAt: new Date(0) } });
  return identity;
}

test("production draft route uses a trusted free baseline, not a test quota callback", async () => {
  const response = await request(app).post("/api/v1/auth/register").send({ email: `${randomUUID()}@example.test`, password }).expect(201);
  const email = response.body.data.user.email;
  const token = (await request(app).post("/api/v1/auth/login").send({ email, password }).expect(200)).body.data.accessToken;
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(201);
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(201);
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(201);
  const full = await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(409);
  expect(full.body.error.code).toBe("DRAFT_QUOTA_EXCEEDED");
});
test.each([9, 10, 11])("C01 archive count %i does not consume draft slots", async count => {
  const { token, user } = await readyDraftIdentity();
  await orm.listing.createMany({ data: Array.from({ length: count }, () => ({ publisherId: user.id, status: "ARCHIVED" as const })) });
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(201);
  expect(await orm.listing.count({ where: { publisherId: user.id, status: "ARCHIVED" } })).toBe(count);
});
test("C01 archive overflow preserves existing drafts and allows another available draft slot", async () => {
  const { token, user } = await readyDraftIdentity();
  await orm.listing.createMany({ data: Array.from({ length: 11 }, () => ({ publisherId: user.id, status: "ARCHIVED" as const })) });
  const draft = await orm.listing.create({ data: { publisherId: user.id, title: "retain" } });
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(201);
  await request(app).patch(`/api/v1/drafts/${draft.id}`).set("Authorization", `Bearer ${token}`).send({ title: "editable" }).expect(200);
  expect(await orm.listing.count({ where: { publisherId: user.id } })).toBe(13);
});
test("historical unpublished content is preserved without consuming draft slots", async () => {
  const { token, user } = await readyDraftIdentity();
  const legacy = await orm.listing.create({ data: { publisherId: user.id, status: "UNPUBLISHED" } });
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(201);
  expect(await orm.listing.findUniqueOrThrow({ where: { id: legacy.id } })).toEqual(legacy);
});
test("trusted BASIC facts determine draft limit without adding gift quotas", async () => {
  const { token, user } = await readyDraftIdentity();
  const now = new Date();
  await orm.entitlementPeriod.create({ data: { ...periodFixture(user.id), startsAt: new Date(now.getTime() - 60000), endsAt: new Date(now.getTime() + 3600000), confirmedAt: new Date(now.getTime() - 60000) } });
  await orm.listing.createMany({ data: Array.from({ length: 29 }, () => ({ publisherId: user.id })) });
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(201);
  const result = await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({}).expect(409);
  expect(result.body.error.code).toBe("DRAFT_QUOTA_EXCEEDED");
});
test("concurrent creation through actual entitlement policy cannot overshoot the last free slot", async () => {
  const { token, user } = await readyDraftIdentity();
  await orm.listing.createMany({ data: [{ publisherId: user.id }, { publisherId: user.id }] });
  const create = () => request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({});
  const responses = await Promise.all([create(), create()]);
  expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
  expect(await orm.listing.count({ where: { publisherId: user.id, status: "DRAFT" } })).toBe(3);
});

test("address can be saved incompletely and never creates a fake shared property", async () => {
  const { token, user } = await readyDraftIdentity();
  const created = await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({ address: { cityCode: "66" } }).expect(201);
  expect(created.body.data.draft).toMatchObject({ addressSource: "DRAFT_COPY", address: { cityCode: "66", districtCode: null, addressLine: null } });
  const row = await orm.listing.findUniqueOrThrow({ where: { id: created.body.data.draft.id } });
  expect(row.publisherId).toBe(user.id); expect(row.propertyId).toBeNull();
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ address: { districtCode: "01", addressLine: "測試路1號" } }).expect(200);
  expect(await orm.draftAddress.findUniqueOrThrow({ where: { listingId: row.id } })).toMatchObject({ cityCode: "66", districtCode: "01", addressLine: "測試路1號" });
});
test("editing one draft copies the linked address without changing shared property or another publisher", async () => {
  const { token, user } = await readyDraftIdentity();
  const property = await orm.property.create({ data: { cityCode: "66", districtCode: "01", addressLine: "原路1號", roomNumber: "A", createdById: otherId, latitude: 24.1234567, longitude: 120.1234567 } });
  const row = await orm.listing.create({ data: { publisherId: user.id, propertyId: property.id } });
  const peer = await orm.listing.create({ data: { publisherId: otherId, propertyId: property.id } });
  const before = await request(app).get(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).expect(200);
  expect(before.body.data.draft.addressSource).toBe("LINKED_PROPERTY");
  expect(before.body.data.draft).not.toHaveProperty("latitude");
  expect(before.body.data.draft.address).not.toHaveProperty("latitude");
  const edited = await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ address: { roomNumber: "B" } }).expect(200);
  expect(edited.body.data.draft).toMatchObject({ addressSource: "DRAFT_COPY", address: { cityCode: "66", districtCode: "01", addressLine: "原路1號", roomNumber: "B" } });
  expect(await orm.property.findUniqueOrThrow({ where: { id: property.id } })).toEqual(property);
  const unchanged = await request(app).get(`/api/v1/drafts/${peer.id}`).set("Authorization", `Bearer ${otherToken}`).expect(200);
  expect(unchanged.body.data.draft.address.roomNumber).toBe("A");
  expect(unchanged.body.data.draft.addressSource).toBe("LINKED_PROPERTY");
});
test("clearing working address does not fall back to the old property or erase it", async () => {
  const { token, user } = await readyDraftIdentity();
  const property = await orm.property.create({ data: { cityCode: "66", districtCode: "01", addressLine: "原址", createdById: user.id } });
  const row = await orm.listing.create({ data: { publisherId: user.id, propertyId: property.id } });
  const response = await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ address: null }).expect(200);
  expect(response.body.data.draft).toMatchObject({ addressSource: "DRAFT_COPY", address: { cityCode: null, districtCode: null, addressLine: null, roomNumber: null, communityName: null } });
  expect((await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).propertyId).toBe(property.id);
  expect(await orm.property.findUniqueOrThrow({ where: { id: property.id } })).toEqual(property);
});
test("changing city clears an omitted previous district even when its code exists in the new city", async () => {
  const { token, user } = await readyDraftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, draftAddress: { create: { cityCode: "66", districtCode: "01", addressLine: "街名待核對" } } } });
  const response = await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ address: { cityCode: "63" } }).expect(200);
  expect(response.body.data.draft.address).toMatchObject({ cityCode: "63", districtCode: null, addressLine: "街名待核對" });
});
test("invalid district-city pair rejects all address and text changes in the same transaction", async () => {
  const { token, user } = await readyDraftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, title: "retain", draftAddress: { create: { cityCode: "66", districtCode: "01" } } } });
  const response = await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ title: "must rollback", address: { cityCode: "63", districtCode: "02" } }).expect(400);
  expect(response.body.error.details[0].path).toBe("address.districtCode");
  expect((await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).title).toBe("retain");
  expect(await orm.draftAddress.findUniqueOrThrow({ where: { listingId: row.id } })).toMatchObject({ cityCode: "66", districtCode: "01" });
});
test("invalid address creation rolls back the listing and does not consume a draft slot", async () => {
  const { token, user } = await readyDraftIdentity();
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({ address: { cityCode: "invalid" } }).expect(400);
  expect(await orm.listing.count({ where: { publisherId: user.id } })).toBe(0);
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({ address: { districtCode: "01" } }).expect(201);
});
test.each(["latitude", "longitude", "listingId", "propertyId"])("does not accept client-controlled address authority field %s", async key => {
  await request(app).patch(`/api/v1/drafts/${listingId}`).set("Authorization", `Bearer ${ownerToken}`).send({ address: { [key]: "forged" } }).expect(400);
});
test("empty address patch is a no-op and foreign address cannot be read or written", async () => {
  const { token, user } = await readyDraftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id } });
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ address: {} }).expect(200);
  expect((await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).updatedAt).toEqual(row.updatedAt);
  expect(await orm.draftAddress.findUnique({ where: { listingId: row.id } })).toBeNull();
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${otherToken}`).send({ address: { addressLine: "overwrite" } }).expect(404);
  await request(app).get(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${otherToken}`).expect(404);
});
test("concurrent address patches preserve different fields in the working copy", async () => {
  const { token, user } = await readyDraftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id } });
  const results = await Promise.all([
    request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ address: { addressLine: "測試路" } }),
    request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ address: { roomNumber: "A" } }),
  ]);
  expect(results.map(response => response.status)).toEqual([200, 200]);
  expect(await orm.draftAddress.findUniqueOrThrow({ where: { listingId: row.id } })).toMatchObject({ addressLine: "測試路", roomNumber: "A" });
});


test("current listing fields and child collections survive POST, GET and unrelated PATCH", async () => {
  const { token, user } = await readyDraftIdentity();
  const payload = { title: "  新房源  ", rentalType: "INDEPENDENT_SUITE", buildingType: "MID_RISE",
    areaPings: 12.34, areaSource: "ESTIMATED", floorMode: "MULTIPLE", floors: [-1, 2], totalFloors: 4,
    elevatorStatus: "UNKNOWN", petPolicy: "DISCUSS", cookingPolicy: "NOT_ALLOWED", laundryStatus: "SHARED",
    dryingStatus: "PRIVATE", garbageStatus: "SELF", subsidyPolicy: "UNKNOWN", minimumLeaseMonths: 12,
    carParkingStatus: "YES", carParkingRequired: false, carParkingFrequency: "MONTHLY",
    motorcycleParkingStatus: "UNKNOWN", occupancyMode: "NEGOTIABLE", contactExtension: "123",
    authorizationDescription: "受房東委託", address: { cityCode: "66", districtCode: "01", addressLine: "測試路1號", buildingNumber: "甲棟", roomNumber: "東側A室", roomIdentifierSource: "CUSTOM", addressKind: "STANDARD" },
    utilityCharges: [{ kind: "ELECTRICITY", mode: "METERED", variableRate: true, description: "夏季與非夏季不同，依說明收取" }],
    equipmentItems: [{ code: "BED", status: "YES" }, { code: "TELEVISION", status: "UNKNOWN" }],
    feeItems: [{ kind: "CAR_PARKING", label: "選配汽車位", mode: "FIXED", amount: 2000, frequency: "MONTHLY", required: false }] };
  const created = await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send(payload).expect(201);
  const id = created.body.data.draft.id;
  expect(created.body.data.draft).toMatchObject({ ...payload, title: "新房源", hasElevator: null, petsAllowed: null, cookingAllowed: false, hasCarParking: true, hasMotorcycleParking: null });
  await request(app).patch(`/api/v1/drafts/${id}`).set("Authorization", `Bearer ${token}`).send({ description: "只改說明" }).expect(200);
  const read = await request(app).get(`/api/v1/drafts/${id}`).set("Authorization", `Bearer ${token}`).expect(200);
  expect(read.body.data.draft).toMatchObject({ ...payload, title: "新房源", description: "只改說明" });
  expect(await orm.listingEquipmentItem.count({ where: { listingId: id } })).toBe(2);
  expect((await orm.listing.findUniqueOrThrow({ where: { id } })).publisherId).toBe(user.id);
  expect(JSON.stringify(read.body)).not.toContain('"listingId"');
});

test("explicit empty child array clears only that collection and null clears only the selected status", async () => {
  const { token } = await readyDraftIdentity();
  const created = await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({
    elevatorStatus: "YES", equipmentItems: [{ code: "BED", status: "NO" }],
    utilityCharges: [{ kind: "WATER", mode: "BY_BILL", source: "自來水帳單" }],
  }).expect(201);
  const id = created.body.data.draft.id;
  const changed = await request(app).patch(`/api/v1/drafts/${id}`).set("Authorization", `Bearer ${token}`).send({ equipmentItems: [], elevatorStatus: null }).expect(200);
  expect(changed.body.data.draft).toMatchObject({ equipmentItems: [], elevatorStatus: null, hasElevator: null,
    utilityCharges: [{ kind: "WATER", mode: "BY_BILL", source: "自來水帳單" }] });
});

test.each([
  { rent: 0 }, { rent: 10000001 }, { areaPings: 1.001 }, { areaPings: 10000.01 }, { bedrooms: 101 },
  { floorFrom: 0 }, { floorFrom: -21 }, { totalFloors: 201 }, { floorMode: "MULTIPLE", floors: [1, 1] },
  { floorMode: "MULTIPLE", floors: [3], totalFloors: 2 }, { floors: [1] },
  { rentalType: "SUITE" }, { buildingType: "RESIDENTIAL_BUILDING" }, { minimumLeaseMonths: 0 },
  { title: " " }, { title: "a".repeat(81) }, { description: "<script>alert(1)</script>" },
  { depositMonths: 100.01 }, { petConditions: "a".repeat(501) }, { contactExtension: "12x" },
  { elevatorStatus: "UNKNOWN", hasElevator: false }, { petPolicy: "DISCUSS", petsAllowed: true },
  { equipmentItems: [{ code: "BED", status: "YES" }, { code: "BED", status: "NO" }] },
  { utilityCharges: [{ kind: "WATER", mode: "INCLUDED", amount: 30 }] },
  { utilityCharges: [{ kind: "ELECTRICITY", mode: "METERED", variableRate: true, rate: 5 }] },
  { feeItems: [{ kind: "OTHER", label: "未知", mode: "FIXED", amount: 1, frequency: "MONTHLY", required: true, listingId: "forged" }] },
])("new draft rejects invalid supplied values without creating content: %j", async payload => {
  const { token, user } = await readyDraftIdentity();
  await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send(payload).expect(400);
  expect(await orm.listing.count({ where: { publisherId: user.id } })).toBe(0);
});

test("legacy ambiguous fields remain readable and unchanged during a new-field edit", async () => {
  const { token, user } = await readyDraftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, rentalType: "SUITE", buildingType: "RESIDENTIAL_BUILDING", areaType: "權狀舊資料", areaPings: 9.1234, minimumLeaseTerm: "兩週", occupancyMode: "DATE", availableFrom: new Date("2020-01-01") } });
  const response = await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ title: "可編輯舊資料", subsidyPolicy: "UNKNOWN" }).expect(200);
  expect(response.body.data.draft).toMatchObject({ rentalType: "SUITE", buildingType: "RESIDENTIAL_BUILDING", areaType: "權狀舊資料", areaSource: null, areaPings: 9.1234, minimumLeaseTerm: "兩週", availableFrom: "2020-01-01" });
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ availableFrom: "2020-01-01" }).expect(400);
});

test("child collections obey ownership and no partial changes survive invalid addresses", async () => {
  const { token, user } = await readyDraftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, title: "原標題", equipmentItems: { create: { code: "BED", status: "YES" } } } });
  const payload = { title: "不該保存", equipmentItems: [{ code: "BED", status: "NO" }] };
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${otherToken}`).send(payload).expect(404);
  await request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`).send({ ...payload, address: { cityCode: "not-a-city" } }).expect(400);
  expect(await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ title: "原標題" });
  expect(await orm.listingEquipmentItem.findMany({ where: { listingId: row.id } })).toMatchObject([{ code: "BED", status: "YES" }]);
});

test("simultaneous edits to independent child collections preserve both changes", async () => {
  const { token, user } = await readyDraftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id } });
  const endpoint = () => request(app).patch(`/api/v1/drafts/${row.id}`).set("Authorization", `Bearer ${token}`);
  await Promise.all([
    endpoint().send({ equipmentItems: [{ code: "BED", status: "YES" }] }).expect(200),
    endpoint().send({ utilityCharges: [{ kind: "WATER", mode: "NOT_PROVIDED" }] }).expect(200),
  ]);
  expect(await orm.listingEquipmentItem.count({ where: { listingId: row.id } })).toBe(1);
  expect(await orm.listingUtilityCharge.count({ where: { listingId: row.id } })).toBe(1);
});

test("a database failure after replacing children rolls back scalar, address and child writes", async () => {
  const { auth, user } = await draftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, title: "保留", equipmentItems: { create: { code: "BED", status: "YES" } } } });
  await orm.$executeRawUnsafe(`CREATE FUNCTION fail_test_fee() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test failure'; END $$`);
  await orm.$executeRawUnsafe(`CREATE TRIGGER fail_test_fee BEFORE INSERT ON "ListingFeeItem" FOR EACH ROW EXECUTE FUNCTION fail_test_fee()`);
  try {
    await expect(createDraftService(orm).patch(auth, row.id, { title: "不應寫入", address: { cityCode: "66" }, equipmentItems: [{ code: "BED", status: "NO" }],
      feeItems: [{ kind: "OTHER", label: "test", mode: "NONE", required: false }] })).rejects.toThrow();
    expect((await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).title).toBe("保留");
    expect(await orm.draftAddress.findUnique({ where: { listingId: row.id } })).toBeNull();
    expect(await orm.listingEquipmentItem.findMany({ where: { listingId: row.id } })).toMatchObject([{ code: "BED", status: "YES" }]);
  } finally {
    await orm.$executeRawUnsafe(`DROP TRIGGER fail_test_fee ON "ListingFeeItem"`);
    await orm.$executeRawUnsafe(`DROP FUNCTION fail_test_fee()`);
  }
});


test("new detail collections cannot be silently overwritten via legacy aggregate fields", async () => {
  const { token } = await readyDraftIdentity();
  const result = await request(app).post("/api/v1/drafts").set("Authorization", `Bearer ${token}`).send({
    equipmentItems: [{ code: "BED", status: "YES" }], utilityCharges: [{ kind: "WATER", mode: "BY_BILL", source: "帳單" }],
    feeItems: [{ kind: "MANAGEMENT", label: "管理費", mode: "FIXED", amount: 1000, frequency: "MONTHLY", required: true }],
  }).expect(201);
  const id = result.body.data.draft.id;
  for (const payload of [{ equipmentMode: "NONE" }, { waterBilling: "INCLUDED" }, { managementFee: 2000 }]) {
    await request(app).patch(`/api/v1/drafts/${id}`).set("Authorization", `Bearer ${token}`).send(payload).expect(400);
  }
  const read = await request(app).get(`/api/v1/drafts/${id}`).set("Authorization", `Bearer ${token}`).expect(200);
  expect(read.body.data.draft).toMatchObject({ equipmentItems: [{ code: "BED", status: "YES" }], utilityCharges: [{ kind: "WATER", mode: "BY_BILL" }], feeItems: [{ amount: 1000 }] });
});

test('R03 half-month service fee and payment details round trip on the compatibility route', async () => {
  const { token } = await readyDraftIdentity();
  const payload = { rent: 20001, contactPhone: '0912345678', feeItems: [
    { kind: 'MANAGEMENT', label: '管理費', mode: 'NONE', required: true },
    { kind: 'SERVICE', label: '服務費', mode: 'PERCENT', percentage: 50, frequency: 'ONCE', required: true, paymentTiming: '簽約時', payee: '房仲公司' },
  ] };
  const result = await request(app).post('/api/v1/drafts').set('Authorization', `Bearer ${token}`).send(payload).expect(201);
  const id = result.body.data.draft.id;
  expect(result.body.data.draft).toMatchObject({ rent: payload.rent, contactPhone: payload.contactPhone, feeItems: expect.arrayContaining(payload.feeItems.map(item => expect.objectContaining(item))) });
  const before = await orm.listingFeeItem.findMany({ where: { listingId: id }, orderBy: { id: 'asc' } });
  await request(app).patch(`/api/v1/drafts/${id}`).set('Authorization', `Bearer ${token}`).send({
    title: '不應保存', feeItems: [{ ...payload.feeItems[1], percentage: 12.25 }],
  }).expect(400);
  expect(await orm.listingFeeItem.findMany({ where: { listingId: id }, orderBy: { id: 'asc' } })).toEqual(before);
  expect((await orm.listing.findUniqueOrThrow({ where: { id } })).title).toBeNull();
  await request(app).patch(`/api/v1/drafts/${id}`).set('Authorization', `Bearer ${token}`).send({ description: '只改說明' }).expect(200);
  const read = await request(app).get(`/api/v1/drafts/${id}`).set('Authorization', `Bearer ${token}`).expect(200);
  expect(read.body.data.draft).toMatchObject({ rent: payload.rent, contactPhone: payload.contactPhone, description: '只改說明', feeItems: expect.arrayContaining(payload.feeItems.map(item => expect.objectContaining(item))) });
});

test('read-only validation is owner-only, no-store, never publishes or changes timestamps', async () => {
  const { token, user } = await readyDraftIdentity();
  const row = await orm.listing.create({ data: { publisherId: user.id, rent: 20000, contactEmail: 'only@example.test' } });
  const url = `/api/v1/drafts/${row.id}/validation`;
  await request(app).get(url).expect(401);
  await request(app).get(url).set('Authorization', `Bearer ${otherToken}`).expect(404);
  const result = await request(app).get(url).set('Authorization', `Bearer ${token}`).expect(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.body.data.validation.confirmedRulesPassed).toBe(false);
  expect(result.body.data.validation.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'CONTACT_CHANNEL_REQUIRED' })]));
  expect(result.body.data.validation.outstandingChecks).toContain('CURRENT_STATE_AND_ATOMIC_PUBLIC_QUOTA');
  expect(JSON.stringify(result.body)).not.toContain('only@example.test');
  expect(await orm.listing.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
});

test.each([{contactPhone:'https://example.test'}, {contactLine:'https://line.me.evil.test/a'}, {contactEmail:'bad'},
  {waterFeeDescription:'<script>alert(1)</script>'}])('draft rejects malformed filled contact or markup atomically: %j', async payload => {
  const { token, user } = await readyDraftIdentity();
  const before = await orm.listing.count({ where: { publisherId: user.id } });
  await request(app).post('/api/v1/drafts').set('Authorization', `Bearer ${token}`).send(payload).expect(400);
  expect(await orm.listing.count({ where: { publisherId: user.id } })).toBe(before);
});
