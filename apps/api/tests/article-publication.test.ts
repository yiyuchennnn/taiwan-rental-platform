import { createHash, randomUUID } from "node:crypto";
import argon2 from "argon2";
import sharp from "sharp";
import request from "supertest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { isolatedDatabase } from "./helpers/isolated-database.js";
import { createSessionService } from "../src/modules/auth/session.service.js";
import { createAccountService } from "../src/modules/accounts/account.service.js";
import { createApp } from "../src/app-factory.js";
import { publicArticleListSchema, publicArticleSchema } from "../src/modules/articles/article-draft.schema.js";
import type { ArticleReleaseProof, ArticleReleaseSource } from "../src/modules/articles/article-publication.service.js";

let fixture: Awaited<ReturnType<typeof isolatedDatabase>>;
let bytes: Buffer;
let sessions: ReturnType<typeof createSessionService>;
const password = "synthetic-strong-password";
const text = { title: "關於租屋的隔離測試", category: "RENTAL_KNOWLEDGE", bodyText: "第一段\n\n第二段與[純文字連結]。" };
const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");

beforeAll(async () => {
  fixture = await isolatedDatabase();
  sessions = createSessionService(fixture.db, 3600);
  bytes = await sharp({ create: { width: 12, height: 12, channels: 3, background: "#215370" } }).webp().toBuffer();
}, 30000);
afterAll(async () => { await fixture?.close(); });

async function identity(withPassword = false) {
  const user = await fixture.db.user.create({ data: {
    email: `${randomUUID()}@isolated-article.invalid`, role: "PUBLISHER",
    ...(withPassword ? { passwordHash: await argon2.hash(password) } : {}),
  } });
  await fixture.db.entitlementAccount.create({ data: {
    userId: user.id, provenance: "isolated-test", verifiedAt: new Date(Date.now() - 1000),
  } });
  const issued = await sessions.create(user.id), bearer = `Bearer ${issued.token}`;
  return { user, bearer, auth: (await sessions.authenticate(issued.token))! };
}
type Identity = Awaited<ReturnType<typeof identity>>;

function app(source?: ArticleReleaseSource) {
  return request(createApp(fixture.db, undefined, undefined, {
    articleRelease: source,
    web: { origin: "https://staging.example.invalid", staging: true },
  }));
}
type Http = ReturnType<typeof app>;

function approvedSource() {
  const facts = new Map<string, ArticleReleaseProof>();
  const key = (id: string, revision: number) => `${id}:${revision}`;
  const source: ArticleReleaseSource = {
    async readProof(_tx, subject) { return facts.get(key(subject.articleId, subject.revision)) ?? null; },
    async readCover() { return bytes; },
  };
  function approve(user: Identity, articleId: string, revision: number, changes: Partial<ArticleReleaseProof> = {}) {
    facts.set(key(articleId, revision), {
      articleId, ownerId: user.user.id, revision, accountRevision: user.user.accountRevision,
      sourceReference: randomUUID(), validUntil: new Date(Date.now() + 60000),
      coverAssetId: randomUUID(), coverDigest: digest(bytes),
      checks: { publisherApproved: true, coverRightsAndBytes: true, capacitySettled: true, accountAndEntitlementLifecycle: true },
      ...changes,
    });
  }
  return { source, approve, revoke(id: string, revision: number) { facts.delete(key(id, revision)); } };
}

const privatePath = (id: string) => `/api/v1/me/articles/${id}`;
const publicPath = (id: string) => `/api/v1/articles/${id}`;
async function create(http: Http, user: Identity) {
  const response = await http.post("/api/v1/me/articles").set("Authorization", user.bearer)
    .set("Idempotency-Key", randomUUID()).send({ draft: text }).expect(201);
  return response.body.data.operation.resourceId as string;
}
async function preview(http: Http, user: Identity, id: string, revision: number) {
  return (await http.post(privatePath(id) + "/preview").set("Authorization", user.bearer)
    .send({ expectedRevision: revision }).expect(200)).body.data.preview;
}
function publish(http: Http, user: Identity, id: string, revision: number, token: string, key = randomUUID()) {
  return http.post(privatePath(id) + "/publish").set("Authorization", user.bearer).set("Idempotency-Key", key)
    .send({ expectedRevision: revision, previewToken: token, confirmed: true });
}
function transition(http: Http, user: Identity, id: string, revision: number, action: string) {
  return http.post(privatePath(id) + "/transitions").set("Authorization", user.bearer).set("Idempotency-Key", randomUUID())
    .send({ expectedRevision: revision, action, confirmed: true });
}
async function publishedId(id: string) {
  return (await fixture.db.articleDraft.findUniqueOrThrow({ where: { id } })).publicId!;
}

test("explicit confirmation binds the selected cover and public updates preserve a safe old version", async () => {
  const clean = approvedSource(), http = app(clean.source), owner = await identity(), outsider = await identity();
  const id = await create(http, owner);
  const initial = await preview(http, owner, id, 1);
  expect(initial.validation.publicationAllowed).toBe(false);
  expect(initial.previewToken).toBeUndefined();
  await publish(http, owner, id, 1, "0".repeat(64)).expect(503);
  clean.approve(owner, id, 1);
  const stale = await preview(http, owner, id, 1);
  clean.approve(owner, id, 1); // A new selected cover and source revision.
  await publish(http, owner, id, 1, stale.previewToken).expect(409).expect(res => expect(res.body.error.code).toBe("PREVIEW_STALE"));
  const ready = await preview(http, owner, id, 1);
  expect(ready.validation.publicationAllowed).toBe(true);
  const privateCover = await http.get(ready.coverPath).set("Authorization", owner.bearer).expect(200);
  expect(privateCover.headers).toMatchObject({ "content-type": "image/webp", "cache-control": "no-store" });
  expect(privateCover.body).toEqual(bytes);
  await http.get(ready.coverPath).set("Authorization", outsider.bearer).expect(404);
  await publish(http, outsider, id, 1, ready.previewToken).expect(404);
  const operationKey = randomUUID();
  const published = await publish(http, owner, id, 1, ready.previewToken, operationKey).expect(200);
  const publicId = await publishedId(id);
  const detail = async () => publicArticleSchema.parse((await http.get(publicPath(publicId)).expect(200)).body.data.article);
  const before = await detail();
  expect(before).toMatchObject({ ...text, publicId, revision: 2, summarySource: "BODY_EXCERPT", summary: text.bodyText });
  expect((await http.get(before.coverPath).expect(200)).body).toEqual(bytes);
  const reader = await http.get(`/articles/${publicId}`).expect(200).expect("Cache-Control", "no-store");
  expect(reader.text).toContain('content="noindex,nofollow"');
  expect(reader.text).toContain(text.bodyText);
  expect(reader.text).toContain(before.coverPath);

  await http.patch(privatePath(id) + "/work-version").set("Authorization", owner.bearer).set("Idempotency-Key", randomUUID())
    .send({ expectedRevision: 2, patch: { title: "只有本人可見的工作版" } }).expect(200);
  await publish(http, owner, id, 3, ready.previewToken).expect(503);
  expect(await detail()).toEqual(before);
  expect((await publish(http, owner, id, 1, ready.previewToken, operationKey).expect(200)).body).toEqual(published.body);
  clean.approve(owner, id, 3);
  await publish(http, owner, id, 3, (await preview(http, owner, id, 3)).previewToken).expect(200);
  expect(await detail()).toMatchObject({ publicId, firstPublishedAt: before.firstPublishedAt, revision: 4, title: "只有本人可見的工作版" });

  await transition(http, owner, id, 4, "archive").expect(200);
  expect((await publish(http, owner, id, 1, ready.previewToken, operationKey).expect(200)).body).toEqual(published.body);
  await http.get(publicPath(publicId)).expect(404);
  await http.get(before.coverPath).expect(404);
  expect((await http.get(`/articles/${publicId}`).expect(404)).text).not.toContain(text.bodyText);
  expect(await fixture.db.articlePublication.findUnique({ where: { publicId } })).toBeNull();
  expect(await fixture.db.articleDraft.findUnique({ where: { id } })).toMatchObject({ status: "ARCHIVED", archiveReason: "MANUAL", publicId, revision: 5 });
});

test("each public read rechecks evidence and cover integrity, and the feed redacts unpublished facts", async () => {
  const isolated = approvedSource(), owner = await identity();
  let corruptCover = false;
  let revokeWhileReadingCover = false;
  const http = app({ ...isolated.source, readCover: async proof => {
    if (revokeWhileReadingCover) isolated.revoke(proof.articleId, proof.revision);
    return corruptCover ? Buffer.from("text content") : bytes;
  } });
  const id = await create(http, owner);
  isolated.approve(owner, id, 1, { ownerId: randomUUID() });
  expect((await preview(http, owner, id, 1)).validation.publicationAllowed).toBe(false);
  isolated.approve(owner, id, 1, { validUntil: new Date(Date.now() - 1) });
  expect((await preview(http, owner, id, 1)).validation.publicationAllowed).toBe(false);
  isolated.approve(owner, id, 1);
  await publish(http, owner, id, 1, (await preview(http, owner, id, 1)).previewToken).expect(200);
  const publicId = await publishedId(id);
  const feed = async () => publicArticleListSchema.parse((await http.get("/api/v1/articles").expect(200)).body.data);
  expect((await feed()).items).toEqual(expect.arrayContaining([expect.objectContaining({ publicId, title: text.title })]));
  expect(JSON.stringify(await feed())).not.toContain("bodyText");
  expect(JSON.stringify(await feed())).not.toContain(owner.user.email);
  corruptCover = true;
  await http.get(publicPath(publicId) + "/cover").expect(503).expect("Content-Type", /json/);
  corruptCover = false;
  revokeWhileReadingCover = true;
  await http.get(publicPath(publicId) + "/cover").expect(503).expect("Content-Type", /json/);
  await http.get(publicPath(publicId)).expect(503);
  expect(await feed()).toMatchObject({ incomplete: true });
  expect((await feed()).items).not.toEqual(expect.arrayContaining([expect.objectContaining({ publicId })]));
  await app().get(publicPath(publicId)).expect(503);
  await app().get("/api/v1/articles").expect(503);
});

test("two publish confirmations cannot take the final public slot, while necessary withdrawal can exceed archive cap", async () => {
  const isolated = approvedSource(), owner = await identity(), http = app(isolated.source);
  const first = await create(http, owner);
  await transition(http, owner, first, 1, "archive").expect(200);
  const second = await create(http, owner);
  isolated.approve(owner, first, 2);
  isolated.approve(owner, second, 1);
  const p = await preview(http, owner, first, 2), q = await preview(http, owner, second, 1);
  const outcomes = await Promise.all([publish(http, owner, first, 2, p.previewToken), publish(http, owner, second, 1, q.previewToken)]);
  expect(outcomes.map(response => response.status).sort()).toEqual([200, 409]);
  expect(outcomes.find(response => response.status === 409)?.body.error.code).toBe("CONTENT_QUOTA_EXCEEDED");
  const published = await fixture.db.articleDraft.findFirstOrThrow({ where: { ownerId: owner.user.id, status: "PUBLISHED" } });
  await fixture.db.articleDraft.createMany({ data: Array.from({ length: 5 }, () => ({ ownerId: owner.user.id, status: "ARCHIVED", archiveReason: "MANUAL" })) });
  await transition(http, owner, published.id, published.revision, "archive").expect(200);
  await transition(http, owner, published.id, published.revision + 1, "trash").expect(200);
  const trashed = await fixture.db.articleDraft.findUniqueOrThrow({ where: { id: published.id } });
  await transition(http, owner, published.id, trashed.revision, "restore").expect(409);
  await fixture.db.articleDraft.update({ where: { id: published.id }, data: { moderationStatus: "SUSPENDED" } });
  await transition(http, owner, published.id, trashed.revision, "restore").expect(200);
  expect(await fixture.db.articleDraft.findUniqueOrThrow({ where: { id: published.id } })).toMatchObject({
    status: "ARCHIVED", archiveReason: "RECOVERED", moderationStatus: "SUSPENDED", recoveryUntil: null,
  });
  await http.get(publicPath(published.publicId!)).expect(404);
});

test("R09 account confirmation includes article revisions and recovery never restores old public data", async () => {
  const isolated = approvedSource(), owner = await identity(true), http = app(isolated.source);
  const id = await create(http, owner);
  isolated.approve(owner, id, 1);
  await publish(http, owner, id, 1, (await preview(http, owner, id, 1)).previewToken).expect(200);
  const publicId = await publishedId(id);
  const account = createAccountService(fixture.db, {
    recoveryLimits: { maxAttempts: 12, windowMs: 60000, maxKeys: 64, previewTtlMs: 30000 },
    readPauseFacts: async () => ({ sourceReference: "isolated-account-fact", version: "1", currentPlan: "FREE", currentPeriodEndsAt: null,
      validUntil: expiration, renewal: { state: "NONE" } }),
  });
  const expiration = new Date(Date.now() + 60000);
  const pause = (previewId: string) => account.pause(owner.auth, randomUUID(), {
    expectedRevision: 1, previewId, password, confirmed: true, renewalUnchanged: true,
  }, "local");
  const saved = await account.preview(owner.auth, "local");
  expect(saved.preview.publicArticlesToArchive).toBe(1);
  await http.patch(privatePath(id) + "/work-version").set("Authorization", owner.bearer).set("Idempotency-Key", randomUUID())
    .send({ expectedRevision: 2, patch: { title: "帳戶暫停前的文章工作版" } }).expect(200);
  await expect(pause(saved.preview.id)).rejects.toMatchObject({ code: "ACCOUNT_PREVIEW_STALE" });
  expect((await pause((await account.preview(owner.auth, "local")).preview.id)).operation.archivedArticles).toBe(1);
  await http.get(publicPath(publicId)).expect(404);
  expect(await fixture.db.articleDraft.findUniqueOrThrow({ where: { id } })).toMatchObject({
    status: "ARCHIVED", archiveReason: "ACCOUNT_SELF_PAUSE", revision: 4, title: "帳戶暫停前的文章工作版",
  });
  await account.resume(randomUUID(), { email: owner.user.email, password, expectedRevision: 2, confirmed: true }, "local");
  await http.get(publicPath(publicId) + "/cover").expect(404);
  expect(await fixture.db.articlePublication.findUnique({ where: { publicId } })).toBeNull();
});
