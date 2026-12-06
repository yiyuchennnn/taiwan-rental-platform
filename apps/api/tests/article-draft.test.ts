import { randomUUID } from "node:crypto";
import express from "express";
import type { ArticleDraft } from "@prisma/client";
import { afterAll, beforeAll, expect, test } from "vitest";
import request from "supertest";
import { isolatedDatabase } from "./helpers/isolated-database.js";
import { createSessionService } from "../src/modules/auth/session.service.js";
import { createArticleDraftRouter } from "../src/modules/articles/article-draft.routes.js";
import { createArticleDraftService } from "../src/modules/articles/article-draft.service.js";
import { articleDraftDtoSchema, articleDraftOperationReceiptSchema, articleDraftPreviewSchema } from "../src/modules/articles/article-draft.schema.js";
import { createApp } from "../src/app-factory.js";

let fixture: Awaited<ReturnType<typeof isolatedDatabase>>;
let app: ReturnType<typeof express>;
let sessions: ReturnType<typeof createSessionService>;
beforeAll(async () => {
  fixture = await isolatedDatabase();
  sessions = createSessionService(fixture.db, 3600);
  app = express(); app.use(express.json()); app.use("/api/v1/me", createArticleDraftRouter(fixture.db));
}, 30000);
afterAll(async () => { await fixture?.close(); });
async function identity(options: { verified?: boolean; role?: "RENTER" | "PUBLISHER" | "ADMIN"; paid?: boolean } = {}) {
  const user = await fixture.db.user.create({ data: { email: `${randomUUID()}@example.test`, role: options.role ?? "PUBLISHER" } });
  if (options.verified !== false) await fixture.db.entitlementAccount.create({ data: {
    userId: user.id, provenance: "isolated-article-test-only", verifiedAt: new Date(Date.now() - 1000),
  } });
  if (options.paid) await fixture.db.entitlementPeriod.create({ data: {
    userId: user.id, source: "PURCHASE", sourceReference: randomUUID(), plan: "BASIC",
    startsAt: new Date(Date.now() - 10000), endsAt: new Date(Date.now() + 86400000), confirmedAt: new Date(Date.now() - 10000),
  } });
  const session = await sessions.create(user.id), auth = (await sessions.authenticate(session.token))!;
  return { id: user.id, auth, bearer: `Bearer ${session.token}` };
}
type Identity = Awaited<ReturnType<typeof identity>>;
type Receipt = { id: string; resourceId: string; currentRevision: number; resultStatus: string };
async function create(user: Identity, draft: unknown = {}, key = randomUUID()): Promise<Receipt> {
  const response = await request(app).post("/api/v1/me/articles").set("Authorization", user.bearer)
    .set("Idempotency-Key", key).send({ draft }).expect(201);
  return articleDraftOperationReceiptSchema.parse(response.body.data.operation);
}
async function read(user: Identity, id: string) {
  const response = await request(app).get(`/api/v1/me/articles/${id}`).set("Authorization", user.bearer).expect(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  return articleDraftDtoSchema.parse(response.body.data.article);
}
function save(user: Identity, id: string, expectedRevision: number, patch: unknown, key = randomUUID()) {
  return request(app).patch(`/api/v1/me/articles/${id}/work-version`).set("Authorization", user.bearer)
    .set("Idempotency-Key", key).send({ expectedRevision, patch });
}
function trash(user: Identity, id: string, expectedRevision: number, key = randomUUID()) {
  return request(app).post(`/api/v1/me/articles/${id}/transitions`).set("Authorization", user.bearer)
    .set("Idempotency-Key", key).send({ expectedRevision, action: "trash", confirmed: true });
}

test("authenticated entry point creates incomplete private drafts and emits only whitelisted content", async () => {
  const user = await identity(), operation = await create(user);
  expect(operation).toMatchObject({ type: "CREATE_ARTICLE_DRAFT", state: "COMPLETED", resultStatus: "DRAFT", currentRevision: 1 });
  const row = await read(user, operation.resourceId);
  expect(row).toMatchObject({ format: "PLAIN_TEXT", title: null, summary: null, category: null, bodyText: null, trashedAt: null });
  expect(Object.keys(row).sort()).toEqual(["id", "revision", "status", "format", "title", "summary", "category", "bodyText", "trashedAt", "recoveryUntil", "createdAt", "updatedAt"].sort());
  await request(app).get(`/api/v1/articles/${row.id}`).expect(404);
  await request(app).post(`/api/v1/me/articles/${row.id}/publish`).set("Authorization", user.bearer).send({}).expect(400);
  await request(app).get(`/api/v1/me/articles/${row.id}`).expect(401);
});

test("real app composition serves private article commands and the full confirmed Unicode body limit", async () => {
  const runtime = createApp(fixture.db), user = await identity(), bodyText = "👩🏽‍💻".repeat(20000);
  const created = await request(runtime).post("/api/v1/me/articles").set("Authorization", user.bearer)
    .set("Idempotency-Key", randomUUID()).send({ draft: { title: "真實組合入口", bodyText } }).expect(201);
  const id = created.body.data.operation.resourceId as string;
  const response = await request(runtime).get(`/api/v1/me/articles/${id}`).set("Authorization", user.bearer).expect(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.body.data.article.bodyText).toBe(bodyText);
  await request(runtime).get(`/api/v1/articles/${id}`).expect(503);
  const listingList = await request(runtime).get("/api/v1/me/listings").set("Authorization", user.bearer).expect(200);
  expect(listingList.body.data.items).toEqual([]);
});

test("private article preview reports missing fields and formal blockers without saving or publishing", async () => {
  const runtime = createApp(fixture.db), user = await identity({ role: "ADMIN" });
  const operation = await create(user);
  const id = operation.resourceId, path = `/api/v1/me/articles/${id}/preview`;
  await fixture.db.user.update({ where: { id: user.id }, data: { publisherVerifiedAt: new Date(), emailVerifiedAt: new Date() } });
  const before = await fixture.db.articleDraft.findUniqueOrThrow({ where: { id } });
  const response = await request(runtime).post(path).set("Authorization", user.bearer).send({ expectedRevision: 1 }).expect(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const result = articleDraftPreviewSchema.parse(response.body.data.preview);
  expect(result).toMatchObject({ articleId: id, revision: 1, format: "PLAIN_TEXT", summarySource: "NONE", validation: {
    confirmedTextRulesPassed: false, publicationAllowed: false, issues: [
      { code: "REQUIRED_FIELD", path: "title" }, { code: "REQUIRED_FIELD", path: "category" },
      { code: "REQUIRED_FIELD", path: "bodyText" }, { code: "ARTICLE_COVER_REQUIRED", path: "cover" },
      { code: "PUBLISHER_VERIFICATION_UNAVAILABLE", path: "publisher" },
    ],
  } });
  expect(await fixture.db.articleDraft.findUniqueOrThrow({ where: { id } })).toEqual(before);
  expect(await fixture.db.articleDraftOperation.count({ where: { articleId: id } })).toBe(1);
  const outsider = await identity();
  await request(runtime).post(path).send({ expectedRevision: 1 }).expect(401);
  await request(runtime).post(path).set("Authorization", outsider.bearer).send({ expectedRevision: 1 }).expect(404);
  await request(runtime).post(path).set("Authorization", user.bearer).send({}).expect(400);
  await request(runtime).post(path).set("Authorization", user.bearer).send({ expectedRevision: 0 }).expect(400);
  await request(runtime).post(path).set("Authorization", user.bearer).send({ expectedRevision: 2 }).expect(409);
  await trash(user, id, 1).expect(200);
  await request(runtime).post(path).set("Authorization", user.bearer).send({ expectedRevision: 2 }).expect(409);
});

test("private article preview uses the author's summary or a plain-text 300-grapheme excerpt", async () => {
  const user = await identity(), bodyText = "👩🏽‍💻".repeat(300) + "\n[文字](https://example.test/)";
  const { resourceId: id } = await create(user, { title: "文章", bodyText, category: "LIVING" });
  const preview = async (revision: number) => articleDraftPreviewSchema.parse((await request(app).post(`/api/v1/me/articles/${id}/preview`)
    .set("Authorization", user.bearer).send({ expectedRevision: revision }).expect(200)).body.data.preview);
  expect(await preview(1)).toMatchObject({
    title: "文章", bodyText, summary: "👩🏽‍💻".repeat(300), summarySource: "BODY_EXCERPT",
    validation: { confirmedTextRulesPassed: true, publicationAllowed: false },
  });
  await save(user, id, 1, { summary: "作者摘要", bodyText: "第一段\n第二段" }).expect(200);
  expect(await preview(2)).toMatchObject({ bodyText: "第一段\n第二段", summary: "作者摘要", summarySource: "AUTHOR" });
  expect(await read(user, id)).toMatchObject({ revision: 2, summary: "作者摘要" });
});

test("plain-text edit, null clearing, no-op revisions and explicit version conflict preserve safe content", async () => {
  const user = await identity(), operation = await create(user, { title: "  初稿  ", summary: "摘要" });
  const bodyText = "# 純文字\n\n兩段內容\n[顯示文字](https://example.test/)";
  const edited = await save(user, operation.resourceId, 1, { bodyText, category: "RENTAL_KNOWLEDGE", summary: null }).expect(200);
  expect(edited.body.data.operation.currentRevision).toBe(2);
  expect(await read(user, operation.resourceId)).toMatchObject({ title: "初稿", summary: null, bodyText, revision: 2 });
  const noop = await save(user, operation.resourceId, 2, { title: "初稿" }).expect(200);
  expect(noop.body.data.operation.currentRevision).toBe(2);
  const stale = await save(user, operation.resourceId, 1, { title: "舊分頁覆寫" }).expect(409);
  expect(stale.body.error.code).toBe("REVISION_CONFLICT");
  expect((await read(user, operation.resourceId)).title).toBe("初稿");
});

test("same-key replay precedes stale revision checks and different payload or target is rejected", async () => {
  const user = await identity({ paid: true }), first = await create(user), second = await create(user);
  const key = randomUUID(), input = { title: "固定修改" };
  const a = await save(user, first.resourceId, 1, input, key).expect(200);
  await save(user, first.resourceId, 2, { summary: "後續版本" }).expect(200);
  const replay = await save(user, first.resourceId, 1, input, key).expect(200);
  expect(replay.body).toEqual(a.body);
  expect(replay.body.data.operation.currentRevision).toBe(2);
  for (const response of [await save(user, first.resourceId, 1, { title: "不同內容" }, key),
    await save(user, second.resourceId, 1, input, key)]) {
    expect(response.status).toBe(409); expect(response.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  }
  expect((await read(user, first.resourceId)).revision).toBe(3);
  expect((await read(user, second.resourceId)).title).toBeNull();
});

test("concurrent replay creates one draft and one safe receipt; replay after trash never resurrects text", async () => {
  const user = await identity(), key = randomUUID(), draft = { title: "唯一文章" };
  const [a, b] = await Promise.all([create(user, draft, key), create(user, draft, key)]);
  expect(a).toEqual(b);
  expect(await fixture.db.articleDraft.count({ where: { ownerId: user.id } })).toBe(1);
  expect(await fixture.db.articleDraftOperation.count({ where: { ownerId: user.id } })).toBe(1);
  await trash(user, a.resourceId, 1).expect(200);
  const replay = await create(user, draft, key);
  expect(replay).toEqual(a);
  expect(await read(user, a.resourceId)).toMatchObject({ status: "TRASHED", revision: 2 });
  expect(JSON.stringify(replay)).not.toContain("唯一文章");
});

test("two distinct requests competing for the final FREE article slot cannot exceed its quota", async () => {
  const user = await identity();
  const responses = await Promise.all([1, 2].map(number => request(app).post("/api/v1/me/articles")
    .set("Authorization", user.bearer).set("Idempotency-Key", randomUUID()).send({ draft: { title: `文章${number}` } })));
  expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
  expect(responses.find(response => response.status === 409)!.body.error.code).toBe("CONTENT_QUOTA_EXCEEDED");
  expect(await fixture.db.articleDraft.count({ where: { ownerId: user.id, status: "DRAFT" } })).toBe(1);
});

test("article draft quota is separate from listing drafts and historic archive excess", async () => {
  const user = await identity();
  // Test fixtures may deliberately exceed historical listing limits; they must
  // not consume the independent article slot or imply paid tool access.
  await fixture.db.listing.createMany({ data: Array.from({ length: 32 }, (_, i) => ({
    publisherId: user.id, status: i < 16 ? "DRAFT" as const : "ARCHIVED" as const,
  })) });
  await create(user, { title: "不與房源共用額度" });
  await request(app).post("/api/v1/me/articles").set("Authorization", user.bearer).set("Idempotency-Key", randomUUID())
    .send({ draft: {} }).expect(409);
});

test("unreconciled or unconfirmed entitlement facts fail creation closed without silently granting FREE", async () => {
  const unknown = await identity({ verified: false });
  const response = await request(app).post("/api/v1/me/articles").set("Authorization", unknown.bearer)
    .set("Idempotency-Key", randomUUID()).send({ draft: {} }).expect(503);
  expect(response.body.error.code).toBe("ENTITLEMENTS_UNAVAILABLE");
  const pending = await identity();
  await fixture.db.entitlementPeriod.create({ data: {
    userId: pending.id, plan: "FLAGSHIP", source: "GIFT", sourceReference: randomUUID(),
    startsAt: new Date(Date.now() - 10000), endsAt: new Date(Date.now() + 86400000), confirmedAt: null,
  } });
  await request(app).post("/api/v1/me/articles").set("Authorization", pending.bearer)
    .set("Idempotency-Key", randomUUID()).send({ draft: {} }).expect(503);
  expect(await fixture.db.articleDraft.count({ where: { ownerId: { in: [unknown.id, pending.id] } } })).toBe(0);
});

test("paid expiry immediately blocks new excess drafts but retains text edit and trash without image cap approval", async () => {
  const user = await identity({ paid: true }), a = await create(user), b = await create(user);
  await fixture.db.entitlementPeriod.updateMany({ where: { userId: user.id }, data: { endsAt: new Date(Date.now() - 1) } });
  await request(app).post("/api/v1/me/articles").set("Authorization", user.bearer)
    .set("Idempotency-Key", randomUUID()).send({ draft: {} }).expect(409);
  await save(user, b.resourceId, 1, { title: "降級後仍可改文" }).expect(200);
  await fixture.db.entitlementAccount.update({ where: { userId: user.id }, data: { verifiedAt: null } });
  await save(user, a.resourceId, 1, { title: "資格需核對亦不丟原稿" }).expect(200);
  await trash(user, a.resourceId, 2).expect(200);
  expect((await read(user, b.resourceId)).title).toBe("降級後仍可改文");
  expect(await fixture.db.mediaUpload.count({ where: { ownerId: user.id } })).toBe(0);
});

test("foreign member and ADMIN cannot read, overwrite, trash, use cursor or inspect another member's receipt", async () => {
  const owner = await identity(), item = await create(owner, { title: "私人機密" });
  for (const intruder of [await identity(), await identity({ role: "ADMIN" })]) {
    const responses = [
      await request(app).get(`/api/v1/me/articles/${item.resourceId}`).set("Authorization", intruder.bearer),
      await save(intruder, item.resourceId, 1, { title: "侵入修改" }),
      await trash(intruder, item.resourceId, 1),
      await request(app).get(`/api/v1/me/articles?cursor=${item.resourceId}`).set("Authorization", intruder.bearer),
      await request(app).get(`/api/v1/me/article-operations/${item.id}`).set("Authorization", intruder.bearer),
    ];
    for (const response of responses) { expect(response.status).toBe(404); expect(JSON.stringify(response.body)).not.toContain("私人機密"); }
  }
  expect((await read(owner, item.resourceId)).revision).toBe(1);
});

test("trash requires confirmation, stops text edits and preserves the original 30-day recovery fact", async () => {
  const user = await identity(), item = await create(user), key = randomUUID();
  await request(app).post(`/api/v1/me/articles/${item.resourceId}/transitions`).set("Authorization", user.bearer)
    .set("Idempotency-Key", randomUUID()).send({ expectedRevision: 1, action: "trash", confirmed: false }).expect(400);
  await trash(user, item.resourceId, 1, key).expect(200);
  const first = await read(user, item.resourceId);
  expect(new Date(first.recoveryUntil!).getTime() - new Date(first.trashedAt!).getTime()).toBe(30 * 86400 * 1000);
  expect(first).toMatchObject({ status: "TRASHED", revision: 2 });
  await trash(user, item.resourceId, 1, key).expect(200);
  await trash(user, item.resourceId, 2).expect(200);
  expect(await read(user, item.resourceId)).toEqual(first);
  const failed = await save(user, item.resourceId, 2, { title: "不能直接恢復" }).expect(409);
  expect(failed.body.error.code).toBe("ARTICLE_DRAFT_STATE_CONFLICT");
  await request(app).delete(`/api/v1/me/articles/${item.resourceId}`).set("Authorization", user.bearer).expect(404);
  await create(user, { title: "回收釋出草稿名額" });
});

test("stable bounded private pagination separates drafts from trash and excludes operation internals", async () => {
  const user = await identity({ paid: true });
  const rows = await Promise.all([1, 2, 3].map(number => create(user, { title: `分頁${number}` })));
  const first = await request(app).get("/api/v1/me/articles?limit=2").set("Authorization", user.bearer).expect(200);
  expect(first.body.data.items).toHaveLength(2); expect(first.body.data.nextCursor).toBeTruthy();
  const next = await request(app).get(`/api/v1/me/articles?limit=2&cursor=${first.body.data.nextCursor}`)
    .set("Authorization", user.bearer).expect(200);
  expect(next.body.data.items).toHaveLength(1); expect(next.body.data.nextCursor).toBeNull();
  expect(new Set([...first.body.data.items, ...next.body.data.items].map(row => row.id)).size).toBe(3);
  await trash(user, rows[0]!.resourceId, 1).expect(200);
  const drafts = await request(app).get("/api/v1/me/articles").set("Authorization", user.bearer).expect(200);
  const trashed = await request(app).get("/api/v1/me/articles?status=TRASHED").set("Authorization", user.bearer).expect(200);
  expect(drafts.body.data.items).toHaveLength(2); expect(trashed.body.data.items).toHaveLength(1);
  await request(app).get("/api/v1/me/articles?limit=51").set("Authorization", user.bearer).expect(400);
  const operation = await request(app).get(`/api/v1/me/article-operations/${rows[0]!.id}`).set("Authorization", user.bearer).expect(200);
  articleDraftOperationReceiptSchema.parse(operation.body.data.operation);
  for (const hidden of ["ownerId", "requestKey", "requestDigest", "bodyText", "password", "token"])
    expect(Object.keys(operation.body.data.operation)).not.toContain(hidden);
});

test("write validation does not echo hostile content and rejects unsupported media, privilege or publish actions", async () => {
  const user = await identity();
  for (const draft of [{ bodyText: "<img src=x onerror=SECRET_EVIL>" }, { category: "PLATFORM_NEWS" },
    { title: "😄".repeat(81) }, { coverAssetId: randomUUID() }, { ownerId: randomUUID() }, { bodyHtml: "<p>危險</p>" }]) {
    const response = await request(app).post("/api/v1/me/articles").set("Authorization", user.bearer)
      .set("Idempotency-Key", randomUUID()).send({ draft }).expect(400);
    expect(response.body.error.code).toBe("VALIDATION_ERROR"); expect(JSON.stringify(response.body)).not.toContain("SECRET_EVIL");
  }
  const item = await create(user);
  await request(app).post(`/api/v1/me/articles/${item.resourceId}/transitions`).set("Authorization", user.bearer)
    .set("Idempotency-Key", randomUUID()).send({ expectedRevision: 1, action: "publish", confirmed: true }).expect(400);
  const missing = await request(app).patch(`/api/v1/me/articles/${item.resourceId}/work-version`).set("Authorization", user.bearer)
    .set("Idempotency-Key", randomUUID()).send({ patch: {} }).expect(400);
  expect(missing.body.error.code).toBe("REVISION_REQUIRED");
  await request(app).post("/api/v1/me/articles").set("Authorization", user.bearer).send({ draft: {} }).expect(400);
  await request(app).post("/api/v1/me/articles").set("Authorization", user.bearer).set("Idempotency-Key", "not-a-key").send({ draft: {} }).expect(400);
});

test("a revoked or disabled account cannot use a previously authenticated service context", async () => {
  const user = await identity(), item = await create(user), service = createArticleDraftService(fixture.db);
  await sessions.revoke(user.auth.sessionId);
  await expect(service.save(user.auth, item.resourceId, randomUUID(), { expectedRevision: 1, patch: { title: "不能寫" } }))
    .rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
  const paused = await identity(), pausedItem = await create(paused);
  // Deliberately inconsistent legacy fixture also fails closed by accountState,
  // rather than trusting the original HTTP authentication snapshot.
  await fixture.db.user.update({ where: { id: paused.id }, data: { accountState: "SELF_PAUSED" } });
  await expect(service.read(paused.auth, pausedItem.resourceId)).rejects.toMatchObject({ status: 401 });
  await expect(service.create(paused.auth, randomUUID(), { draft: {} })).rejects.toMatchObject({ status: 401 });
  expect((await fixture.db.articleDraft.findUnique({ where: { id: pausedItem.resourceId } }))?.revision).toBe(1);
});

test("expiry of the recovery fact does not pretend a purge or support restoration straight into draft", async () => {
  const user = await identity(), item = await create(user);
  const at = new Date(Date.now() - 35 * 86400 * 1000), service = createArticleDraftService(fixture.db, () => at);
  // Use a valid session spanning the deliberately old clock for this isolated
  // retention fixture. This only records the lifecycle fact; no storage purge.
  await service.trash(user.auth, item.resourceId, randomUUID(), { expectedRevision: 1, action: "trash", confirmed: true });
  const row: ArticleDraft | null = await fixture.db.articleDraft.findUnique({ where: { id: item.resourceId } });
  expect(row?.status).toBe("TRASHED"); expect(row?.recoveryUntil!.getTime()).toBeLessThan(Date.now());
  await request(app).post(`/api/v1/me/articles/${item.resourceId}/transitions`).set("Authorization", user.bearer)
    .set("Idempotency-Key", randomUUID()).send({ expectedRevision: 2, action: "restore", confirmed: true }).expect(409)
    .expect(res => expect(res.body.error.code).toBe("ARTICLE_DRAFT_STATE_CONFLICT"));
});
