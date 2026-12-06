import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Express } from "express";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { createApp } from "../src/app-factory.js";

const baselineMigration = "20261112000000_content_commands";
const baselineRevision = "c170874";
const apiRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const migrationsRoot = join(apiRoot, "prisma", "migrations");
const namespace = "isolated-rehearsal";
const owner = "ops:legacy-active";
const pausedOwner = "ops:legacy-inactive";
const legacyDraft = "26b95aa4-3722-4e10-9113-62bb44ac1067";
const removable = "c223453a-ff8e-4420-a01c-ac1d72468893";
const sensitive = "f05beb2c-8873-4c17-9751-0b70a86d9151";
const publishedId = "30b71cd5-237c-47fa-bfa2-fa033cdc187f";
const token = randomBytes(32).toString("base64url");
const tokenHash = createHash("sha256").update(token).digest("hex");
const auth = { Authorization: `Bearer ${token}` };
const fixedNow = "2026-12-04T00:00:00.000Z";

const root = mkdtempSync("/tmp/rental-restore-");
const cluster = join(root, "pg");
const socket = join(root, "socket");
const pgPort = 55435;
const toolsEnv = {
  PATH: process.env.PATH,
  LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH,
  LC_ALL: "C",
};
mkdirSync(socket, { mode: 0o700 });

const timings: Record<string, number> = {};
async function measure<T>(name: string, action: () => T | Promise<T>): Promise<T> {
  const start = performance.now();
  try { return await action(); }
  finally { timings[name] = Math.round(performance.now() - start); }
}

function run(binary: string, args: string[]) {
  return execFileSync(binary, args, { env: toolsEnv, timeout: 60_000, maxBuffer: 1_000_000, encoding: "utf8" });
}

function buildPreviousArtifact() {
  const previous = join(root, "previous");
  const archive = join(root, "previous.tar");
  mkdirSync(previous);
  run("git", ["-C", repoRoot, "archive", "--format=tar", "--output", archive, baselineRevision,
    "package.json", "apps/api/package.json", "apps/api/tsconfig.json", "apps/api/prisma/schema.prisma", "apps/api/src"]);
  run("tar", ["-xf", archive, "-C", previous]);
  const installed = join(repoRoot, "node_modules");
  const staged = join(previous, "node_modules");
  mkdirSync(join(staged, "@prisma"), { recursive: true });
  for (const name of readdirSync(installed).filter(name => name !== "@prisma" && !name.startsWith("."))) {
    symlinkSync(join(installed, name), join(staged, name));
  }
  for (const name of readdirSync(join(installed, "@prisma")).filter(name => name !== "client")) {
    symlinkSync(join(installed, "@prisma", name), join(staged, "@prisma", name));
  }
  cpSync(join(installed, "@prisma", "client"), join(staged, "@prisma", "client"), { recursive: true });

  const previousApi = join(previous, "apps", "api");
  const schema = join(previousApi, "prisma", "schema.prisma");
  const original = readFileSync(schema, "utf8");
  const clientOutput = join(staged, ".prisma", "client");
  ok(original.includes('provider = "prisma-client-js"'));
  writeFileSync(schema, original.replace('provider = "prisma-client-js"', `provider = "prisma-client-js"\n  output = ${JSON.stringify(clientOutput)}`));
  const buildEnv = { ...toolsEnv, PRISMA_GENERATE_SKIP_AUTOINSTALL: "1" };
  const node = (entry: string, args: string[]) => execFileSync(process.execPath, [join(installed, entry), ...args],
    { cwd: previousApi, env: buildEnv, timeout: 60_000, stdio: "pipe" });
  node("prisma/build/index.js", ["generate", "--schema", schema]);
  node("typescript/bin/tsc", ["--project", join(previousApi, "tsconfig.json")]);
  return {
    factory: pathToFileURL(join(previousApi, "dist", "app-factory.js")).href,
    client: pathToFileURL(join(clientOutput, "index.js")).href,
  };
}

function connection(database: string) {
  return { host: socket, user: "postgres", port: pgPort, database, connectionTimeoutMillis: 5000 };
}

async function withDb<T>(name: string, task: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client(connection(name));
  await client.connect();
  try { return await task(client); }
  finally { await client.end(); }
}

function dump(database: string, name: string) {
  const file = join(root, name);
  run("pg_dump", ["--host", socket, "--port", String(pgPort), "--username", "postgres",
    "--dbname", database, "--format", "custom", "--no-owner", "--no-privileges", "--file", file]);
  ok(statSync(file).size > 0);
  return file;
}

function restore(database: string, file: string) {
  run("createdb", ["--host", socket, "--port", String(pgPort), "--username", "postgres", "--maintenance-db", "postgres", database]);
  run("pg_restore", ["--host", socket, "--port", String(pgPort), "--username", "postgres",
    "--dbname", database, "--exit-on-error", "--single-transaction", "--no-owner", "--no-privileges", file]);
}

async function migrate(db: Client, names: string[]) {
  for (const name of names) {
    await db.query(readFileSync(join(migrationsRoot, name, "migration.sql"), "utf8"));
  }
}

async function seed(db: Client) {
  await db.query(`INSERT INTO "User" (id, email, "isActive", "updatedAt")
    VALUES ($1, 'active@example.test', true, now()), ($2, 'inactive@example.test', false, now())`, [owner, pausedOwner]);
  await db.query(`INSERT INTO "EntitlementAccount" ("userId", "verifiedAt", provenance)
    VALUES ($1, $2, 'ISOLATED_OPERATIONS_FIXTURE')`, [owner, fixedNow]);
  await db.query(`INSERT INTO "AuthSession" (id, "userId", "tokenHash", "expiresAt")
    VALUES ('ops:session', $1, $2, now() + interval '1 day')`, [owner, tokenHash]);
  await db.query(`INSERT INTO "City" (code, name, "publicationPolicy")
    VALUES ('OPS', '隔離搜尋演練', 'OPEN'), ('REV', '隔離撤回演練', 'OPEN')`);
  await db.query(`INSERT INTO "Listing" (id, "publisherId", status, title, "publicId", "updatedAt", "trashedAt")
    VALUES ($1, $2, 'DRAFT', '保留舊稿', gen_random_uuid(), now(), NULL),
           ($3, $2, 'TRASHED', '日誌準備刪除', gen_random_uuid(), now(), now()),
           ($4, $2, 'PUBLISHED', '公開資料待撤回', $5, now(), NULL)`, [legacyDraft, owner, removable, sensitive, publishedId]);
  await db.query(`INSERT INTO "ListingPublication" ("listingId", "publicId", revision, snapshot, "updatedAt")
    VALUES ($1, $2, 1, jsonb_build_object('cityCode', 'REV')::jsonb, now())`, [sensitive, publishedId]);
  await db.query(`INSERT INTO "MediaAsset" (id, "displayUrl", "thumbnailUrl", "displayBytes", "thumbnailBytes")
    VALUES ('image-proven', 'private:fixture/display', 'private:fixture/thumbnail', 800, 200),
           ('image-unknown', 'private:unknown/display', 'private:unknown/thumbnail', NULL, 100)`);
  await db.query(`INSERT INTO "MediaUpload" (id,"ownerId","requestKey","inputDigest","listingId",nonce,namespace,state,"reservedBytes",
    "leaseUntil","rightsConfirmedAt","updatedAt")
    VALUES ('image-proven',$1,'proof','fixture',$2,'nonce',$3,'ATTACHED',1000,now(),now(),now()),
           ('image-unknown',$1,'unknown','fixture',$2,'nonce',$3,'ATTACHED',300,now(),now(),now())`, [owner, legacyDraft, namespace]);
  await db.query(`INSERT INTO "ListingMedia" (id, url, "listingId", "assetId") VALUES
    ('ops:known', 'private:fixture/display', $1, 'image-proven'),
    ('ops:unknown', 'private:unknown/display', $1, 'image-unknown')`, [legacyDraft]);
}

async function migratedFacts(db: Client) {
  const accounts = await db.query(`SELECT id, "accountState" AS state, "isActive" AS active FROM "User" ORDER BY id`);
  deepStrictEqual(accounts.rows, [{ id: owner, state: "ACTIVE", active: true }, { id: pausedOwner, state: "RESTRICTED", active: false }]);
  const media = await db.query(`SELECT id, "formalBytes" AS bytes FROM "MediaUpload" ORDER BY id`);
  deepStrictEqual(media.rows, [{ id: "image-proven", bytes: "1000" }, { id: "image-unknown", bytes: null }]);
  equal((await db.query(`SELECT count(*)::int AS n FROM "ListingMedia" WHERE "listingId" = $1`, [legacyDraft])).rows[0].n, 2);
}

async function protection(db: Client) {
  return (await db.query(`SELECT
      (SELECT status::text FROM "Listing" WHERE id = $1) AS deleted,
      (SELECT status::text FROM "Listing" WHERE id = $2) AS withdrawn,
      (SELECT count(*)::int FROM "ListingPublication" WHERE "listingId" = $2) AS projection,
      (SELECT "revokedAt" IS NOT NULL FROM "AuthSession" WHERE id = 'ops:session') AS revoked
  `, [removable, sensitive])).rows[0];
}

// Intentionally tiny synthetic journal from outside the dump. This exercises
// a recovery constraint, never a production command or general replay format.
async function applyRecoveryFixture(db: Client) {
  await db.query("BEGIN");
  try {
    await db.query(`UPDATE "Listing" SET status = 'DELETED', revision = 2, "trashedAt" = NULL WHERE id = $1 AND revision = 1`, [removable]);
    await db.query(`UPDATE "Listing" SET status = 'ARCHIVED', revision = 2 WHERE id = $1 AND revision = 1`, [sensitive]);
    await db.query(`DELETE FROM "ListingPublication" WHERE "listingId" = $1`, [sensitive]);
    await db.query(`UPDATE "AuthSession" SET "revokedAt" = $1 WHERE id = 'ops:session' AND "revokedAt" IS NULL`, [fixedNow]);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

async function startApp(app: Express): Promise<{ server: Server; base: string }> {
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback listener");
  return { server, base: `http://127.0.0.1:${address.port}/api/v1` };
}

async function closeApp(server: Server | undefined) {
  if (server) await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
}

async function previousSmoke(database: string, paths: ReturnType<typeof buildPreviousArtifact>) {
  const imported = await import(paths.client) as { PrismaClient?: typeof PrismaClient; default?: { PrismaClient: typeof PrismaClient } };
  const { createApp: createPreviousApp } = await import(paths.factory) as { createApp: (prisma: PrismaClient) => Express };
  const PreviousPrismaClient = imported.PrismaClient ?? imported.default?.PrismaClient;
  ok(PreviousPrismaClient);
  const prisma = new PreviousPrismaClient({ adapter: new PrismaPg(connection(database)) });
  let server: Server | undefined;
  try {
    // This is the compiled previous factory with its own generated schema.
    // Disabled providers prevent the old application from touching external state.
    const app = await startApp(createPreviousApp(prisma));
    server = app.server;
    const request = (path: string, options: RequestInit = {}) =>
      fetch(app.base + path, { ...options, signal: AbortSignal.timeout(5000) });
    const readiness = await request("/readiness");
    equal(readiness.status, 200);
    equal((await readiness.json()).data.capabilities.publication, false);
    const previousDraft = await request("/me/listings/" + legacyDraft, { headers: auth });
    equal(previousDraft.status, 200);
    equal((await previousDraft.json()).data.listing.id, legacyDraft);
    const create = await request("/me/listings", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ draft: { title: "回退演練的草稿" } }),
    });
    equal(create.status, 201);
    const { operation } = (await create.json()).data;
    const readOldWrite = await withDb(database, async db => (await db.query(
      `SELECT title, status::text FROM "Listing" WHERE id = $1`, [operation.resourceId],
    )).rows[0]);
    deepStrictEqual(readOldWrite, { title: "回退演練的草稿", status: "DRAFT" });
  } finally {
    try { await closeApp(server); }
    finally { await prisma.$disconnect(); }
  }
}

async function smoke(database: string, load: boolean) {
  const prisma = new PrismaClient({ adapter: new PrismaPg(connection(database)) });
  let server: Server | undefined;
  try {
    // No provider SDK, account policy, storage credentials or publication evidence.
    const app = await startApp(createApp(prisma, undefined, undefined, { searchCursorSecret: Buffer.alloc(32, 7) }));
    server = app.server;
    const request = (path: string, headers?: Record<string, string>) => fetch(app.base + path, {
      headers, signal: AbortSignal.timeout(5_000),
    });
    const readiness = await request("/readiness");
    equal(readiness.status, 200);
    equal((await readiness.json()).data.capabilities.publication, false);
    if (!load) {
      const privateRequest = await request("/me/listings/" + legacyDraft, auth);
      equal(privateRequest.status, 401);
      await privateRequest.arrayBuffer();
      const withdrawn = await request("/listings/" + publishedId);
      equal(withdrawn.status, 404);
      await withdrawn.arrayBuffer();
      return;
    }

    const samples: number[] = [];
    const report = new Map<string, number>();
    await Promise.all(Array.from({ length: 8 }, async (_, lane) => {
      for (let i = 0; i < 10; i++) {
        const privateRead = (lane + i) % 2 === 0;
        const start = performance.now();
        const resp = await request(privateRead ? "/me/listings/" + legacyDraft : "/listings?cityCode=OPS", privateRead ? auth : undefined);
        const body = await resp.json();
        equal(resp.status, 200);
        if (privateRead) equal(body.data.listing.id, legacyDraft);
        else deepStrictEqual(body.data.items, []);
        const label = privateRead ? "authenticated_draft" : "public_empty_search";
        report.set(label, (report.get(label) ?? 0) + 1);
        samples.push(performance.now() - start);
      }
    }));
    samples.sort((a, b) => a - b);
    return { sampleCount: samples.length, concurrency: 8, routes: Object.fromEntries(report), p95Ms: Math.round(samples[Math.ceil(samples.length * 0.95) - 1]!), p99Ms: Math.round(samples[Math.ceil(samples.length * 0.99) - 1]!) };
  } finally {
    try {
      await closeApp(server);
    } finally { await prisma.$disconnect(); }
  }
}

let started = false;
let report: unknown;
try {
  run("initdb", ["-D", cluster, "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8"]);
  run("pg_ctl", ["-D", cluster, "-l", join(root, "pg.log"),
    "-o", `-k ${socket} -p ${pgPort} -c listen_addresses='' -c unix_socket_permissions=0700`, "-w", "start"]);
  started = true;
  const postgres = await withDb("postgres", async db => {
    const result = (await db.query(`SELECT current_setting('server_version') AS version,
      current_setting('listen_addresses') AS tcp, inet_server_addr() IS NULL AS local`)).rows[0];
    equal(result.tcp, "");
    equal(result.local, true);
    return result.version;
  });
  const migrations = readdirSync(migrationsRoot).filter(name => /^\d{14}_/.test(name)).sort();
  const baselineEnd = migrations.indexOf(baselineMigration);
  ok(baselineEnd >= 0 && baselineEnd < migrations.length - 1);
  const prior = migrations.slice(0, baselineEnd + 1), newer = migrations.slice(baselineEnd + 1);

  await measure("baselineMigrationsMs", () => withDb("postgres", async db => { await migrate(db, prior); await seed(db); }));
  const oldBackup = await measure("baselineBackupMs", () => dump("postgres", "baseline.dump"));
  await measure("baselineRestoreMs", () => restore("expanded", oldBackup));
  await measure("forwardMigrationsMs", () => withDb("expanded", async db => { await migrate(db, newer); await migratedFacts(db); }));
  const previous = await measure("previousArtifactBuildMs", buildPreviousArtifact);
  await measure("previousArtifactApiSmokeMs", () => previousSmoke("expanded", previous));
  const load = await measure("apiSmokeAndLoadMs", () => smoke("expanded", true));
  const expandedBackup = await measure("expandedBackupMs", () => dump("expanded", "expanded.dump"));
  await measure("expandedRestoreMs", () => restore("restored", expandedBackup));
  await withDb("restored", async db => { await migratedFacts(db); });
  const before = { deleted: "TRASHED", withdrawn: "PUBLISHED", projection: 1, revoked: false };
  const after = { deleted: "DELETED", withdrawn: "ARCHIVED", projection: 0, revoked: true };
  await withDb("expanded", async db => {
    deepStrictEqual(await protection(db), before);
    await applyRecoveryFixture(db);
    deepStrictEqual(await protection(db), after);
  });
  await measure("recoverProtectionFactsMs", () => withDb("restored", async db => {
    deepStrictEqual(await protection(db), before);
    await applyRecoveryFixture(db);
    await applyRecoveryFixture(db);
    deepStrictEqual(await protection(db), after);
  }));
  await measure("recoveredApiSmokeMs", () => smoke("restored", false));
  report = {
    scope: "isolated_postgresql_rehearsal", postgres, node: process.version, baselineRevision, baselineMigration, migrations: migrations.length,
    forwardMigrations: newer, backupBytes: { baseline: statSync(oldBackup).size, expanded: statSync(expandedBackup).size },
    timings, load, restoredFacts: ["legacy_draft_and_media", "known_and_unknown_formal_bytes", "active_and_restricted_accounts", "synthetic_post_backup_deletion_withdrawal_and_session_revocation"],
    migrationExecution: "ordered_sql",
    rollbackCompatibility: {
      validated: ["previous_compiled_api_readiness", "previous_compiled_api_authenticated_draft_read", "previous_compiled_api_draft_create_on_expanded_schema"],
      disableUntilCompatible: ["old_image_writes", "old_media_cleanup", "external_side_effects"],
    },
  };
} finally {
  if (started) run("pg_ctl", ["-D", cluster, "-m", "fast", "-w", "stop"]);
  rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(report, null, 2));
