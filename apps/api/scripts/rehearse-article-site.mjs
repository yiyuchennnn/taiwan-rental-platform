import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import sharp from "sharp";
import { createApp } from "../src/app-factory.ts";
import { isolatedDatabase } from "../tests/helpers/isolated-database.ts";

// The source recognizes exactly one explicit synthetic work revision.
async function createArticleSiteRehearsal() {
  const cover = await sharp({ create: { width: 64, height: 36, channels: 3, background: "#215370" } }).webp().toBuffer();
  const coverDigest = createHash("sha256").update(cover).digest("hex");
  const sourceReference = `isolated-article:${randomUUID()}`;
  let approved = null;
  let coverAvailable = false;

  return {
    source: {
      async readProof(_tx, subject) {
        return approved && approved.articleId === subject.articleId && approved.ownerId === subject.ownerId &&
          approved.revision === subject.revision && approved.accountRevision === subject.accountRevision ? approved : null;
      },
      async readCover(proof) { return coverAvailable && proof.sourceReference === sourceReference ? cover : null; },
    },
    async run({ db, publisher, renter, origin, ownerId, screenshotDirectory }) {
      const title = "信安隔離演練文章";
      const body = "找房前先確認費用明細。\n\n看屋時核對可使用的設備。";
      const prepare = publisher.getByRole("button", { name: "準備發布", exact: true });
      const preview = publisher.locator("[data-article-preview]");
      const confirm = publisher.locator('[data-article-action="confirm-intent"]');
      assert.equal((await publisher.goto(`${origin}/publisher/articles`)).status(), 200);
      await publisher.getByRole("button", { name: "新增文章草稿" }).click();
      await publisher.getByRole("heading", { name: "編輯文章" }).waitFor();
      await publisher.getByLabel("文章標題").fill(title);
      await publisher.getByLabel("分類").selectOption("RENTAL_KNOWLEDGE");
      await publisher.getByRole("textbox", { name: /^內文/ }).fill(body);
      await publisher.getByRole("button", { name: "儲存並預覽" }).click();
      await preview.locator('[data-article-issue="ARTICLE_RELEASE_UNAVAILABLE"]').waitFor();
      assert.equal(await prepare.count(), 0);
      assert.equal(await preview.locator("[data-article-body]").textContent(), body);
      await preview.getByText("由內文擷取的摘要", { exact: true }).waitFor();
      assert.equal((await renter.goto(`${origin}/articles`)).status(), 200);
      await renter.getByRole("heading", { name: "目前沒有可閱讀的文章" }).waitFor();

      const row = await db.articleDraft.findFirstOrThrow({ where: { ownerId, title, status: "DRAFT" },
        include: { owner: { select: { accountRevision: true } } } });
      approved = {
        articleId: row.id, ownerId, revision: row.revision, accountRevision: row.owner.accountRevision, sourceReference, validUntil: null,
        coverAssetId: randomUUID(), coverDigest,
        checks: { publisherApproved: true, coverRightsAndBytes: true, capacitySettled: true, accountAndEntitlementLifecycle: true },
      };
      await publisher.getByRole("button", { name: "私人預覽", exact: true }).click();
      await preview.getByText(/目前無法預覽這張封面/).waitFor();
      assert.equal(await prepare.count(), 0);
      coverAvailable = true;
      await publisher.setViewportSize({ width: 390, height: 844 });
      await publisher.getByRole("button", { name: "私人預覽", exact: true }).click();
      await prepare.waitFor();
      assert.equal(await preview.locator("img[data-article-cover]").evaluate(element => element.naturalWidth), 64);
      assert.ok(await publisher.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      await prepare.click();
      assert.equal(await publisher.evaluate(() => document.activeElement?.id), "article-confirm-heading");
      assert.equal(await db.articlePublication.count({ where: { articleId: row.id } }), 0);
      await confirm.click();
      await publisher.getByText("已發布這個版本。", { exact: true }).waitFor();

      const publicLink = await publisher.getByRole("link", { name: /查看公開頁/ }).getAttribute("href");
      assert.match(publicLink, /^\/articles\/[a-f0-9-]+$/);
      await renter.reload();
      await renter.getByRole("link", { name: new RegExp(title) }).click();
      await renter.getByRole("heading", { name: title, exact: true }).waitFor();
      assert.equal(new URL(renter.url()).pathname, publicLink);
      assert.equal(await renter.locator(".ar-prose").textContent(), body);
      assert.ok(!(await renter.content()).includes(sourceReference));
      assert.ok(await renter.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
      await renter.waitForFunction(() => document.querySelector(".ar-cover img")?.naturalWidth === 64);
      const coverPath = await renter.locator(".ar-cover img").getAttribute("src");
      if (screenshotDirectory) {
        await mkdir(screenshotDirectory, { recursive: true });
        await publisher.screenshot({ path: join(screenshotDirectory, "article-publisher-mobile.png"), fullPage: true });
        await renter.screenshot({ path: join(screenshotDirectory, "article-renter-mobile.png"), fullPage: true });
      }

      const withdrawal = publisher.getByRole("button", { name: "停止公開並封存", exact: true });
      await withdrawal.click();
      await confirm.click();
      await publisher.getByText("文章狀態已更新為已封存。", { exact: true }).waitFor();
      assert.equal((await renter.reload()).status(), 404);
      await renter.getByRole("heading", { name: "這篇文章目前無法查看" }).waitFor();
      assert.equal((await renter.request.get(`${origin}${coverPath}`)).status(), 404);
      assert.ok(!(await renter.content()).includes(body));
      await renter.getByRole("link", { name: "回文章列表" }).click();
      await renter.getByRole("heading", { name: "目前沒有可閱讀的文章" }).waitFor();
    },
  };
}

// The browser and API bind only to loopback. PostgreSQL is a fresh Unix-socket
// cluster that never loads real credentials, integrated merchant or R2 config.
const { chromium } = createRequire(import.meta.url)("playwright");
const article = await createArticleSiteRehearsal();
const fixture = await isolatedDatabase();
let app, browser;
const server = createServer((request, response) => app(request, response));
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stagingAccessPassword = randomBytes(24).toString("base64url");
  const httpCredentials = { username: "xinan-staging", password: stagingAccessPassword, origin };
  app = createApp(fixture.db, undefined, undefined, {
    web: { origin, staging: true, stagingAccessPassword }, articleRelease: article.source,
  });
  browser = await chromium.launch({ executablePath: process.env.XINAN_CHROMIUM_EXECUTABLE || undefined, headless: true });
  const publisher = await browser.newPage({ viewport: { width: 1440, height: 940 }, httpCredentials });
  const renter = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, httpCredentials });
  const pageErrors = [];
  for (const page of [publisher, renter]) {
    page.setDefaultTimeout(12_000);
    page.on("pageerror", error => pageErrors.push(error.message));
  }
  await publisher.goto(`${origin}/publisher`);
  await publisher.locator('[data-pub-action="auth-register"]').click();
  const email = `${randomUUID()}@article-rehearsal.invalid`;
  await publisher.locator('input[name="email"]').fill(email);
  await publisher.locator('input[name="password"]').fill(randomBytes(24).toString("base64url"));
  await publisher.locator('form[data-pub-form="auth"] button[type="submit"]').click();
  await publisher.getByRole("heading", { name: "我的房源" }).waitFor();
  const owner = await fixture.db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
  await article.run({ db: fixture.db, publisher, renter, origin, ownerId: owner.id, screenshotDirectory: process.env.XINAN_SCREENSHOTS_DIR });
  assert.deepEqual(pageErrors, []);
  console.log("PASS: isolated article draft, missing proof, blocked cover, explicit publication, mobile reader, withdrawal and cover removal");
} finally {
  await browser?.close();
  if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await fixture.close();
}
