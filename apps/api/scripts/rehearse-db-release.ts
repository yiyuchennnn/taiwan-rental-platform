import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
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
import sharp from "sharp";
import { createApp } from "../src/app-factory.js";
import { publicListingDetailSchema, publicListingSchema } from "../src/modules/listings/public-listing.schema.js";
import type { PublicationEvidenceReader } from "../src/modules/listings/publication-evidence.js";
import { publicSearchResponseSchema } from "../src/modules/listings/public-search.schema.js";
import type { MediaDependencies } from "../src/modules/media/draft-media.service.js";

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
const gate = { "X-Staging-Access": randomBytes(32).toString("base64url") };
const workloadCity = "REV";
const workloadDistricts = ["01", "02", "03"];
const workloadListings = 72;
const imageSlots = 3;
const pageSize = 8;
const privateAddress = "ISOLATED_PRIVATE_ADDRESS";
const privateWorkTitle = "ISOLATED_PRIVATE_WORK_TITLE";
const contactPhone = "0000000000";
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
  const media = await db.query(`SELECT id, "formalBytes" AS bytes FROM "MediaUpload" WHERE id IN ('image-proven', 'image-unknown') ORDER BY id`);
  deepStrictEqual(media.rows, [{ id: "image-proven", bytes: "1000" }, { id: "image-unknown", bytes: null }]);
  equal((await db.query(`SELECT count(*)::int AS n FROM "ListingMedia" WHERE "listingId" = $1`, [legacyDraft])).rows[0].n, 2);
}

async function createWorkload() {
  const variants = {
    display: await sharp({ create: { width: 960, height: 640, channels: 3, background: "#366758" } }).webp().toBuffer(),
    thumbnail: await sharp({ create: { width: 360, height: 240, channels: 3, background: "#6d9b82" } }).webp().toBuffer(),
  };
  const entries = Array.from({ length: workloadListings }, (_, index) => {
    const publicId = index === 0 ? publishedId : randomUUID();
    const listingId = index === 0 ? sensitive : randomUUID();
    const media = Array.from({ length: imageSlots }, () => ({ id: randomUUID(), assetId: randomUUID() }));
    const snapshot = publicListingSchema.parse({
      publicId, revision: 1, publicationHistory: "KNOWN", firstPublishedAt: fixedNow,
      title: `隔離演練房源 ${String(index + 1).padStart(2, "0")}`,
      description: "合成資料，用於多房源的隔離維運演練。",
      rentalType: "ENTIRE_HOME", buildingType: "APARTMENT", rent: 12_000 + index * 100,
      feeSummary: null, contactName: "演練聯絡人", contactPhone, contactLine: null,
      cityCode: workloadCity, districtCode: workloadDistricts[index % workloadDistricts.length],
      images: media.map(({ id }, slot) => ({
        id, isCover: slot === 0,
        displayPath: `/api/v1/listings/${publicId}/images/${id}/display`,
        thumbnailPath: `/api/v1/listings/${publicId}/images/${id}/thumbnail`,
      })),
    });
    return { listingId, media, snapshot };
  });
  const listingIds = new Map<string, string>(entries.map(({ listingId, snapshot }) => [listingId, snapshot.publicId]));
  const assetIds = new Set<string>(entries.flatMap(({ media }) => media.map(({ assetId }) => assetId)));
  const immutable = () => { throw new Error("Synthetic workload store is read-only"); };
  const media: MediaDependencies = {
    namespace,
    createStore: () => ({
      reserve: immutable, put: immutable, restoreReservation: immutable, reconcileReservation: immutable, remove: immutable,
      async read(id, variant) {
        if (!assetIds.has(id)) throw new Error("Asset not in the synthetic workload");
        return Buffer.from(variants[variant]);
      },
    }),
    leaseMs: 5_000,
    options: { maxInputBytes: 1_000_000, maxInputPixels: 1_000_000, displayMaxEdge: 960, thumbnailMaxEdge: 360, quality: 82, timeoutSeconds: 5 },
  };
  // Scoped synthetic proof for read-path load only, alongside the normal public guard.
  const evidence: PublicationEvidenceReader = async (_tx, row) => row.publisherId === owner && row.revision === 1 &&
    listingIds.get(row.id) === row.publicId && row.contactPhone === contactPhone ? {
      revision: row.revision, sourceReference: "ISOLATED_WORKLOAD_ONLY", validUntil: null,
      verifiedChannels: { phone: true, line: false },
      checks: { identity: true, contactControl: true, address: true, privacy: true, duplicateUnit: true,
        imageRightsAndAssets: true, capacityAccounting: true, accountAndEntitlementLifecycle: true },
    } : null;
  return { entries, variants, assetIds, media, evidence };
}

type Workload = Awaited<ReturnType<typeof createWorkload>>;

async function seedWorkload(db: Client, { entries, variants }: Workload) {
  const formalBytes = variants.display.length + variants.thumbnail.length;
  await db.query("BEGIN");
  try {
    for (const code of workloadDistricts) {
      await db.query(`INSERT INTO "District" (code, name, "cityCode") VALUES ($1, $2, $3)`,
        [code, `隔離行政區 ${code}`, workloadCity]);
    }
    for (const { listingId, snapshot, media } of entries) {
      await db.query(`INSERT INTO "Listing" (id, "publisherId", status, title, "publicId", "updatedAt", "firstPublishedAt",
        "publicationHistory", "contactPhone") VALUES ($1, $2, 'PUBLISHED', $3, $4, now(), $5, 'KNOWN', $6)
        ON CONFLICT (id) DO UPDATE SET title = excluded.title, "firstPublishedAt" = excluded."firstPublishedAt",
          "publicationHistory" = excluded."publicationHistory", "contactPhone" = excluded."contactPhone"`,
        [listingId, owner, privateWorkTitle, snapshot.publicId, fixedNow, contactPhone]);
      await db.query(`INSERT INTO "DraftAddress" ("listingId", "cityCode", "districtCode", "addressLine", "updatedAt")
        VALUES ($1, $2, $3, $4, now())`, [listingId, workloadCity, snapshot.districtCode, privateAddress]);
      await db.query(`INSERT INTO "ListingPublication" ("listingId", "publicId", revision, snapshot, "updatedAt")
        VALUES ($1, $2, $3, $4::jsonb, now()) ON CONFLICT ("listingId") DO UPDATE SET snapshot = excluded.snapshot`,
        [listingId, snapshot.publicId, snapshot.revision, JSON.stringify(snapshot)]);
      for (const [sortOrder, { id, assetId }] of media.entries()) {
        const locator = `private:fixture/${assetId}`;
        await db.query(`INSERT INTO "MediaAsset" (id, "displayUrl", "thumbnailUrl", "displayBytes", "thumbnailBytes", "gpsRemovedAt")
          VALUES ($1, $2, $3, $4, $5, now())`,
          [assetId, `${locator}/display`, `${locator}/thumbnail`, variants.display.length, variants.thumbnail.length]);
        await db.query(`INSERT INTO "MediaUpload" (id,"ownerId","requestKey","inputDigest","listingId",nonce,namespace,state,
          "reservedBytes", "formalBytes", "leaseUntil", "rightsConfirmedAt", "updatedAt")
          VALUES ($1, $2, $1, 'fixture', $3, $1, $4, 'ATTACHED', $5, $5, now(), now(), now())`,
          [assetId, owner, listingId, namespace, formalBytes]);
        await db.query(`INSERT INTO "ListingMedia" (id, "listingId", "assetId", url, "sortOrder", "isCover")
          VALUES ($1, $2, $3, $4, $5, $6)`, [id, listingId, assetId, `${locator}/display`, sortOrder, sortOrder === 0]);
      }
    }
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

async function verifyRestoredWorkload(db: Client, { entries, assetIds, variants }: Workload) {
  const references = (await db.query(`SELECT media.id, media."listingId", upload.id AS "assetId", media."sortOrder", media."isCover"
    FROM "ListingMedia" media JOIN "MediaAsset" asset ON asset.id = media."assetId"
    JOIN "MediaUpload" upload ON upload.id = asset.id AND upload."listingId" = media."listingId"
    WHERE upload.id = ANY($1::text[]) AND upload.namespace = $2 AND upload.state = 'ATTACHED'
      AND asset."displayBytes" = $3 AND asset."thumbnailBytes" = $4 AND upload."formalBytes" = $3::bigint + $4::bigint`,
    [[...assetIds], namespace, variants.display.length, variants.thumbnail.length])).rows;
  const expected = new Map(entries.flatMap(({ listingId, media }) => media.map(({ id, assetId }, sortOrder) =>
    [id, { id, listingId, assetId, sortOrder, isCover: sortOrder === 0 }])));
  deepStrictEqual(new Map(references.map(reference => [reference.id, reference])), expected);
  const count = (await db.query(`SELECT count(*)::int AS count FROM "ListingPublication" WHERE snapshot->>'cityCode' = $1`,
    [workloadCity])).rows[0].count;
  equal(count, entries.length);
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

async function startApp(build: (origin: string) => Express): Promise<{ server: Server; base: string; origin: string }> {
  let app: Express;
  const server = createServer((req, res) => app(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing loopback listener");
  const origin = `http://127.0.0.1:${address.port}`;
  try { app = build(origin); }
  catch (error) { await closeApp(server); throw error; }
  return { server, base: `${origin}/api/v1`, origin };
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
    const app = await startApp(() => createPreviousApp(prisma));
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

async function withWorkloadApp<T>(database: string, workload: Workload, task: (request: RequestWorkload) => Promise<T>) {
  const prisma = new PrismaClient({ adapter: new PrismaPg(connection(database)) });
  let server: Server | undefined;
  try {
    const app = await startApp(origin => createApp(prisma, workload.media, workload.evidence, {
      searchCursorSecret: Buffer.alloc(32, 7),
      web: { origin, staging: true, stagingAccessPassword: gate["X-Staging-Access"] },
    }));
    server = app.server;
    const request: RequestWorkload = (path, headers = gate) => {
      const url = new URL(path, app.origin);
      equal(url.origin, app.origin, "Workload must remain on the isolated loopback server");
      return fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(5_000) });
    };
    const readiness = await request("/api/v1/readiness");
    equal(readiness.status, 200);
    deepStrictEqual((await readiness.json()).data.capabilities, { draftCommands: true, imageUpload: false, publication: false });
    return await task(request);
  } finally {
    try {
      await closeApp(server);
    } finally { await prisma.$disconnect(); }
  }
}

type RequestWorkload = (path: string, headers?: Record<string, string>) => Promise<Response>;
type Entry = Workload["entries"][number];
const searchPath = `/api/v1/listings?cityCode=${workloadCity}&sort=RENT_ASC&limit=${pageSize}`;
const htmlSearchPath = searchPath.replace("/api/v1/listings?", "/search?");

async function verifySearch(request: RequestWorkload, path: string, entries: Entry[]) {
  const response = await request(path);
  equal(response.status, 200, path);
  equal(response.headers.get("cache-control"), "no-store");
  const raw = await response.json();
  const { data } = publicSearchResponseSchema.parse(raw);
  deepStrictEqual(data.items, entries.map(({ snapshot }) => snapshot));
  equal(data.page.returnedCount, entries.length);
  ok(!JSON.stringify(raw).includes(privateAddress));
  return data.nextCursor;
}

async function verifyDetail(request: RequestWorkload, { snapshot }: Entry) {
  const path = `/api/v1/listings/${snapshot.publicId}`;
  const response = await request(path);
  equal(response.status, 200, path);
  equal(response.headers.get("cache-control"), "no-store");
  const raw = await response.json();
  const { details: _details, ...listingSummary } = publicListingDetailSchema.parse(raw.data.listing);
  deepStrictEqual(listingSummary, snapshot);
  ok(!JSON.stringify(raw).includes(privateAddress));
}

async function verifyImage(request: RequestWorkload, entry: Entry, variant: keyof Workload["variants"], variants: Workload["variants"]) {
  const path = entry.snapshot.images[0][`${variant}Path`];
  const response = await request(path);
  equal(response.status, 200, path);
  equal(response.headers.get("content-type"), "image/webp");
  equal(response.headers.get("cache-control"), "no-store");
  deepStrictEqual(Buffer.from(await response.arrayBuffer()), variants[variant]);
}

async function readHtml(request: RequestWorkload, path: string) {
  const response = await request(path);
  equal(response.status, 200, path);
  match(response.headers.get("content-type") ?? "", /^text\/html/);
  const html = await response.text();
  ok(html.includes('content="noindex,nofollow"'));
  ok(!html.includes(privateAddress) && !html.includes(privateWorkTitle));
  return html;
}

function latency(samples: number[]) {
  const ranked = [...samples].sort((a, b) => a - b);
  const percentile = (p: number) => Math.round(ranked[Math.ceil(ranked.length * p) - 1]);
  return { requests: ranked.length, p50Ms: percentile(0.50), p95Ms: percentile(0.95), p99Ms: percentile(0.99) };
}

async function runWorkload(database: string, workload: Workload) {
  const { entries, variants } = workload;
  const firstPage = entries.slice(0, pageSize);
  const concurrency = 8;
  const rounds = 5;
  return withWorkloadApp(database, workload, async request => {
    const denied = await request(htmlSearchPath, {});
    equal(denied.status, 401);
    equal((await denied.json()).error.code, "STAGING_ACCESS_REQUIRED");
    const next = await verifySearch(request, searchPath, firstPage);
    ok(next, "Populated search must return a continuation");
    await verifySearch(request, `${searchPath}&cursor=${encodeURIComponent(next)}`, entries.slice(pageSize, 2 * pageSize));
    const district = workloadDistricts[1];
    const maxRent = 13_000;
    const filteredPage = entries.filter(({ snapshot }) => snapshot.districtCode === district && snapshot.rent <= maxRent);
    ok(filteredPage.length > 0 && filteredPage.length < pageSize);
    equal(await verifySearch(request, `${searchPath}&districtCode=${district}&rentMax=${maxRent}`, filteredPage), null);
    const routes = [
      { name: "authenticated_draft", run: async () => {
        const response = await request(`/api/v1/me/listings/${legacyDraft}`, { ...gate, ...auth });
        equal(response.status, 200);
        equal((await response.json()).data.listing.id, legacyDraft);
      } },
      { name: "populated_search_api", run: () => verifySearch(request, searchPath, firstPage) },
      { name: "populated_search_html", run: async () => {
        const html = await readHtml(request, htmlSearchPath);
        for (const { snapshot } of firstPage) ok(html.includes(snapshot.title));
        ok(!html.includes(entries[pageSize].snapshot.title));
      } },
      { name: "listing_detail_api", run: (entry: Entry) => verifyDetail(request, entry) },
      { name: "listing_detail_html", run: async ({ snapshot }: Entry) => {
        const html = await readHtml(request, `/listings/${snapshot.publicId}`);
        ok(html.includes(snapshot.title) && html.includes(snapshot.images[0].displayPath));
      } },
      { name: "cover_display", run: (entry: Entry) => verifyImage(request, entry, "display", variants) },
      { name: "cover_thumbnail", run: (entry: Entry) => verifyImage(request, entry, "thumbnail", variants) },
    ].map(route => ({ ...route, samples: [] as number[] }));
    const requestsPerLane = routes.length * rounds;
    const measuredStarted = performance.now();
    await Promise.all(Array.from({ length: concurrency }, async (_, lane) => {
      for (let index = 0; index < requestsPerLane; index++) {
        const route = routes[(lane + index) % routes.length];
        const entry = entries[(lane * requestsPerLane + index) % entries.length];
        const start = performance.now();
        await route.run(entry);
        route.samples.push(performance.now() - start);
      }
    }));
    return {
      fixture: { publishedListings: entries.length, districts: workloadDistricts.length, imagesPerListing: imageSlots,
        imageAssets: workload.assetIds.size, storage: "read_only_fixture", authority: "synthetic" },
      concurrency, searchPageSize: pageSize, elapsedMs: Math.round(performance.now() - measuredStarted),
      aggregate: latency(routes.flatMap(route => route.samples)),
      routes: Object.fromEntries(routes.map(route => [route.name, latency(route.samples)])),
      limitations: ["localhost_http_and_database", "synthetic_small_images_and_verification", "not_hosted_capacity_or_sla"],
    };
  });
}

async function verifyRecovery(database: string, workload: Workload) {
  await withWorkloadApp(database, workload, async request => {
    const denied = await request(`/api/v1/me/listings/${legacyDraft}`, { ...gate, ...auth });
    equal(denied.status, 401);
    await denied.arrayBuffer();
    const [withdrawn, retained] = workload.entries;
    for (const path of [`/api/v1/listings/${publishedId}`, `/listings/${publishedId}`, withdrawn.snapshot.images[0].displayPath,
      withdrawn.snapshot.images[0].thumbnailPath]) {
      const response = await request(path);
      equal(response.status, 404, path);
      await response.arrayBuffer();
    }
    await verifySearch(request, searchPath, workload.entries.slice(1, pageSize + 1));
    const html = await readHtml(request, htmlSearchPath);
    ok(!html.includes(withdrawn.snapshot.title));
    ok(html.includes(retained.snapshot.title));
    await verifyDetail(request, retained);
    await verifyImage(request, retained, "display", workload.variants);
    await verifyImage(request, retained, "thumbnail", workload.variants);
  });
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
  const workload = await createWorkload();
  await measure("seedWorkloadMs", () => withDb("expanded", db => seedWorkload(db, workload)));
  const load = await measure("apiSmokeAndLoadMs", () => runWorkload("expanded", workload));
  const expandedBackup = await measure("expandedBackupMs", () => dump("expanded", "expanded.dump"));
  await measure("expandedRestoreMs", () => restore("restored", expandedBackup));
  await withDb("restored", async db => { await migratedFacts(db); await verifyRestoredWorkload(db, workload); });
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
  await measure("recoveredApiSmokeMs", () => verifyRecovery("restored", workload));
  report = {
    scope: "isolated_postgresql_rehearsal", postgres, node: process.version, baselineRevision, baselineMigration, migrations: migrations.length,
    forwardMigrations: newer, backupBytes: { baseline: statSync(oldBackup).size, expanded: statSync(expandedBackup).size },
    timings, load, restoredFacts: ["legacy_draft_and_media", "known_and_unknown_formal_bytes", "active_and_restricted_accounts",
      "populated_public_snapshots_and_attached_media_references", "synthetic_post_backup_deletion_withdrawal_and_session_revocation",
      "withdrawn_html_api_and_both_image_routes_blocked", "retained_search_detail_and_both_image_variants_available"],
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
