import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { join } from "node:path";
import { once } from "node:events";
import { checkStagingListing } from "./check-staging-listing.ts";
import { createStagingPublicationFixture } from "../tests/helpers/staging-publication.ts";

// Optional QA tool. This is never imported by the deployable application.
const { chromium } = createRequire(import.meta.url)("playwright");
const fixture = await createStagingPublicationFixture({ photoCount: 7 });
const mapSource = { authority: "isolated-browser-review", revision: "synthetic-v1" };
let browser;
let app;
const server = createServer((req, res) => app(req, res));
const screenshotDirectory = process.env.XINAN_SCREENSHOTS_DIR;
const action = name => `[data-pub-action="${name}"]`;

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const stagingAccessPassword = randomBytes(24).toString("base64url");
  const httpCredentials = { username: "xinan-staging", password: stagingAccessPassword, origin };
  const stagingHeaders = { "X-Staging-Access": stagingAccessPassword };
  const web = { origin, staging: true, stagingAccessPassword };
  app = fixture.createApplication({ web, publicMapSource: mapSource });
  assert.equal((await fetch(`${origin}/`)).status, 401);
  assert.equal((await fetch(`${origin}/api/v1/health`)).status, 200);
  browser = await chromium.launch({ executablePath: process.env.XINAN_CHROMIUM_EXECUTABLE || undefined, headless: true });
  const publisherContext = await browser.newContext({ viewport: { width: 1440, height: 940 }, httpCredentials });
  const publisher = await publisherContext.newPage();
  publisher.setDefaultTimeout(12_000);
  const pageErrors = [];
  publisher.on("pageerror", error => pageErrors.push(error.message));
  await publisher.goto(`${origin}/publisher`);
  await publisher.locator(action("auth-register")).click();
  const email = `${randomUUID()}@${fixture.emailDomain}`;
  await publisher.locator('input[name="email"]').fill(email);
  await publisher.locator('input[name="password"]').fill("SyntheticBrowserPassword123!");
  await publisher.locator('form[data-pub-form="auth"] button[type="submit"]').click();
  await publisher.getByRole("heading", { name: "我的房源" }).waitFor();
  assert.ok((await publisher.context().cookies()).some(cookie => cookie.name === "xinan-dev-session" && cookie.httpOnly));
  assert.ok(!(await publisher.evaluate(() => document.cookie)).includes("xinan-dev-session"));
  await publisher.locator(action("create")).first().click();
  const titleField = '[data-pub-field="title"]';
  const areaField = '[data-pub-field="areaPings"]';
  const saveDraft = publisher.locator('form[data-pub-form="draft"] button[type="submit"]');
  const saveFeedback = publisher.locator("[data-pub-save-feedback]");
  const isDraftSave = request => request.method() === "PATCH" && request.url().endsWith("/work-version");
  const footerFeedbackVisible = () => saveFeedback.evaluate(summary => {
    const bounds = summary.getBoundingClientRect();
    return bounds.top < window.innerHeight && bounds.bottom > 0;
  });

  await publisher.locator(titleField).fill(fixture.draft.title);
  await publisher.locator(areaField).fill("0");
  const blockedSaveRequests = [];
  const recordBlockedSave = request => { if (isDraftSave(request)) blockedSaveRequests.push(request); };
  publisher.on("request", recordBlockedSave);
  await saveDraft.click();
  const areaIssue = saveFeedback.locator(action("save-issue")).filter({ hasText: "面積" });
  await areaIssue.waitFor();
  assert.ok(await footerFeedbackVisible(), "The save feedback must be visible at the bottom of the form");
  assert.equal(blockedSaveRequests.length, 0, "An invalid field must block the draft PATCH");
  publisher.off("request", recordBlockedSave);
  await areaIssue.click();
  await publisher.waitForFunction(selector => document.activeElement?.matches(selector), areaField);
  assert.equal(await publisher.locator(areaField).inputValue(), "0");
  await publisher.locator(areaField).fill("");

  await publisher.setViewportSize({ width: 390, height: 844 });
  const longTitle = "租".repeat(81);
  await publisher.locator(titleField).fill(longTitle);
  await publisher.locator(action("next")).click();
  const [invalidResponse] = await Promise.all([
    publisher.waitForResponse(response => isDraftSave(response.request())),
    saveDraft.click(),
  ]);
  assert.equal(invalidResponse.status(), 400);
  const titleIssue = saveFeedback.locator(action("save-issue")).filter({ hasText: "房源標題" });
  await titleIssue.waitFor();
  assert.ok(await footerFeedbackVisible(), "The server error must be visible at the bottom of the mobile form");
  await titleIssue.click();
  await publisher.waitForFunction(selector => document.activeElement?.matches(selector), titleField);
  assert.equal(await publisher.locator(titleField).inputValue(), longTitle);
  await publisher.locator(titleField).fill(fixture.draft.title);
  await saveDraft.click();
  await saveFeedback.getByText("草稿已儲存。", { exact: true }).waitFor();
  await publisher.setViewportSize({ width: 1440, height: 940 });

  const { address, ...draftFields } = fixture.draft;
  const addressControl = field => publisher.locator(`[data-pub-field="address.${field}"]`);
  const city = addressControl("cityCode");
  const district = addressControl("districtCode");
  assert.equal(await district.locator('option:not([value=""])').count(), 0);
  await city.selectOption({ label: "隔離縣市" });
  await district.selectOption({ label: "隔離區" });
  await addressControl("addressKind").selectOption(address.addressKind);
  await addressControl("roomIdentifierSource").selectOption(address.roomIdentifierSource);
  await addressControl("addressLine").fill(address.addressLine);
  await addressControl("roomNumber").fill(address.roomNumber);
  await saveDraft.click();
  await saveFeedback.getByText("草稿已儲存。", { exact: true }).waitFor();

  // Fill the remaining repetitive fixture fields through the same authenticated
  // browser transport. Address values are already saved through the editor.
  const user = await fixture.db.user.findUniqueOrThrow({ where: { email } });
  const listing = await fixture.db.listing.findFirstOrThrow({ where: { publisherId: user.id } });
  await publisher.evaluate(async ({ id, revision, patch }) => {
    const { api } = await import("/assets/site.js");
    await api(`/api/v1/me/listings/${id}/work-version`, {
      method: "PATCH", body: { expectedRevision: revision, patch }, headers: { "Idempotency-Key": crypto.randomUUID() },
    });
  }, { id: listing.id, revision: listing.revision, patch: draftFields });
  await publisher.reload();
  await publisher.locator(action("open")).click();
  for (const [field, value] of Object.entries(address)) {
    assert.equal(await addressControl(field).inputValue(), value, `Saved address field ${field} should reload`);
  }
  await publisher.locator(`${action("step")}[data-step="3"]`).click();
  await publisher.locator("[data-pub-rights]").check();
  await publisher.locator("[data-pub-upload]").setInputFiles(fixture.images.map((buffer, index) => ({ name: `synthetic-${index}.png`, mimeType: "image/png", buffer })));
  await publisher.waitForFunction(({ selector, count }) => document.querySelectorAll(selector).length === count,
    { selector: action("remove-image"), count: fixture.images.length });
  await publisher.locator(action("cover")).first().click();
  await publisher.waitForFunction(({ selector, count }) => document.querySelectorAll(selector).length === count,
    { selector: action("cover"), count: fixture.images.length - 1 });
  await publisher.locator(`.pui-steps ${action("step")}[data-step="4"]`).click();
  const preview = async () => {
    const [response] = await Promise.all([
      publisher.waitForResponse(response => response.url().endsWith("/preview") && response.status() === 200),
      publisher.locator(action("preview")).click(),
    ]);
    return (await response.json()).data.preview;
  };
  await preview();
  await publisher.getByText(/發布查核目前無法確認/).waitFor();
  assert.equal(await publisher.locator(action("publish")).isDisabled(), true);
  if (screenshotDirectory) {
    await mkdir(screenshotDirectory, { recursive: true });
    await publisher.screenshot({ path: join(screenshotDirectory, "publisher-preview.png"), fullPage: true });
  }

  // Reassemble the isolated server with a single authorized reviewer after the case exists.
  const reviewer = await browser.newPage({ viewport: { width: 1280, height: 900 }, httpCredentials });
  reviewer.setDefaultTimeout(12_000);
  reviewer.on("pageerror", error => pageErrors.push(error.message));
  const reviewerEmail = `review-${randomUUID()}@${fixture.emailDomain}`;
  const reviewerPassword = "IsolatedReviewerPassword123!";
  await reviewer.goto(`${origin}/publisher`);
  await reviewer.locator(action("auth-register")).click();
  await reviewer.locator('input[name="email"]').fill(reviewerEmail);
  await reviewer.locator('input[name="password"]').fill(reviewerPassword);
  await reviewer.locator('form[data-pub-form="auth"] button[type="submit"]').click();
  await reviewer.getByRole("heading", { name: "我的房源" }).waitFor();
  const reviewerUser = await fixture.db.user.findUniqueOrThrow({ where: { email: reviewerEmail } });
  const stagingReview = {
    listingId: listing.id, reviewerUserId: reviewerUser.id, caseReference: "isolated-listing-case",
    policyReference: "isolated-review-policy", expiresAt: new Date(Date.now() + 600_000).toISOString(),
    publicationReview: true,
  };
  app = fixture.createApplication({ web: { ...web, stagingReview }, publicMapSource: mapSource });
  const readiness = await fetch(`${origin}/api/v1/readiness`, { headers: stagingHeaders });
  assert.equal(readiness.status, 200);
  assert.equal((await readiness.json()).data.capabilities.publication, true);
  const ownerReview = await publisher.request.get(`${origin}/api/v1/staging/review`, {
    headers: stagingHeaders,
  });
  assert.equal(ownerReview.status(), 404);
  const ownerWorkspace = await publisherContext.newPage();
  try {
    await ownerWorkspace.goto(`${origin}/publisher`);
    await ownerWorkspace.locator(action("open")).waitFor();
    assert.equal(await ownerWorkspace.locator('a[href="/staging/review"]').count(), 0);
  } finally {
    await ownerWorkspace.close();
  }
  await reviewer.reload();
  await reviewer.getByRole("heading", { name: "我的房源" }).waitFor();
  const reviewLink = reviewer.getByRole("link", { name: "預備站查核", exact: true });
  assert.equal(await reviewLink.getAttribute("href"), "/staging/review");
  await reviewLink.click();
  await reviewer.getByRole("heading", { name: `案件 ${stagingReview.caseReference}`, exact: true }).waitFor();
  await reviewer.getByRole("heading", { name: "發布前查核", exact: true }).waitFor();
  assert.ok(!(await reviewer.content()).includes(fixture.draft.address.addressLine));
  assert.ok(!(await reviewer.content()).includes(fixture.draft.contactPhone));

  async function recordReview(button, label, reference, expectedBadge) {
    await reviewer.getByRole("button", { name: `${button} ${label}`, exact: true }).click();
    const form = reviewer.locator("[data-review-decision]");
    await form.locator('[name="reference"]').fill(reference);
    await form.locator('[name="password"]').fill(reviewerPassword);
    await form.locator('[name="confirmed"]').check();
    await form.locator("[data-review-submit]").click();
    const row = reviewer.locator(".sreview-fields > div").filter({ has: reviewer.getByText(label, { exact: true }) });
    await row.getByText(expectedBadge, { exact: true }).waitFor();
  }

  for (const [label, reference] of [
    ["Email 控制權", "email"], ["刊登身分及授權", "publisher"], ["地址及出租單位", "address"],
    ["電話控制權", "phone"], ["LINE 控制權", "line"],
  ]) {
    await recordReview("記錄通過", label, `isolated-${reference}`, "查核通過");
  }
  const withoutPublicationReview = await preview();
  assert.equal(withoutPublicationReview.validation.confirmedRulesPassed, true);
  assert.equal(withoutPublicationReview.publicationEvidenceStatus, "UNAVAILABLE");
  await publisher.getByText(/發布查核目前無法確認/).waitFor();
  assert.equal(await publisher.locator(action("publish")).isDisabled(), true);
  assert.equal(await fixture.db.listingPublication.count({ where: { listingId: listing.id } }), 0);

  await recordReview("撤銷結果", "LINE 控制權", "isolated-line-revoked", "已撤銷");
  for (const [label, reference] of [
    ["公開地址與隱私", "publication-privacy"],
    ["重複出租單位", "publication-duplicate-unit"],
    ["照片使用權", "publication-image-rights"],
  ]) {
    await recordReview("記錄通過", label, `isolated-${reference}`, "查核通過");
  }

  const upload = await fixture.db.mediaUpload.findFirstOrThrow({
    where: { listingId: listing.id, state: "ATTACHED" },
    select: { id: true, namespace: true },
  });
  await fixture.db.mediaUpload.update({ where: { id: upload.id }, data: { namespace: `unrelated-${upload.namespace}` } });
  try {
    assert.equal((await preview()).publicationEvidenceStatus, "UNAVAILABLE");
    assert.equal(await fixture.db.listingPublication.count({ where: { listingId: listing.id } }), 0);
  } finally {
    await fixture.db.mediaUpload.update({ where: { id: upload.id }, data: { namespace: upload.namespace } });
  }

  assert.equal((await preview()).publicationEvidenceStatus, "AVAILABLE");
  await publisher.locator("[data-pub-confirm]").check();
  await publisher.locator(action("publish")).click();
  await publisher.getByText("後端已確認發布成功。", { exact: true }).waitFor();
  const publicListing = await fixture.db.listing.findUniqueOrThrow({ where: { id: listing.id } });
  const readback = await checkStagingListing([origin, publicListing.publicId, "phone"], stagingAccessPassword);
  assert.equal(readback.scope, "STAGING_PUBLIC_READBACK");
  assert.equal(readback.images, fixture.images.length);
  await fixture.db.publicMapRelease.create({ data: { ...mapSource, approvedAt: new Date() } });
  const reviewedArea = await fixture.db.publicMapArea.create({ data: {
    authority: mapSource.authority, sourceRevision: mapSource.revision,
    latitude: 24.2, longitude: 120.7, west: 120.65, south: 24.15, east: 120.75, north: 24.25,
  } });
  await fixture.db.publicMapAssignment.create({ data: {
    authority: mapSource.authority, sourceRevision: mapSource.revision,
    publicId: publicListing.publicId, publicationRevision: publicListing.revision, areaId: reviewedArea.id,
  } });

  const renter = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, httpCredentials });
  renter.setDefaultTimeout(12_000);
  renter.on("pageerror", error => pageErrors.push(error.message));
  const home = await renter.goto(`${origin}/`);
  assert.equal(home.status(), 200);
  assert.match(await renter.title(), /信安/);
  await renter.waitForFunction(() => document.querySelector('.r-hero-photo img')?.naturalWidth > 0);
  assert.ok(await renter.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  if (screenshotDirectory) {
    await mkdir(screenshotDirectory, { recursive: true });
    await renter.screenshot({ path: join(screenshotDirectory, "home-mobile.png"), fullPage: true });
  }
  assert.equal((await renter.goto(`${origin}/map?rentMax=20001&sort=RENT_ASC`)).status(), 200);
  const viewport = renter.locator('[data-map-window]');
  const marker = viewport.locator('[data-map-point]');
  await marker.waitFor();
  assert.ok(await renter.getByRole('link', { name: new RegExp(fixture.draft.title) }).isVisible());
  assert.ok(await renter.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  const boundsInput = renter.locator('[data-map-form] input[name="bbox"]');
  const initialBounds = await boundsInput.inputValue();
  const areaHash = await marker.getAttribute('href');
  assert.ok(areaHash);
  await marker.press('Enter');
  await renter.waitForFunction(area => document.activeElement?.id === area, areaHash.slice(1));
  assert.equal(await marker.getAttribute('aria-current'), 'location');
  const areaExtent = viewport.locator('[data-map-extent]');
  assert.ok((await areaExtent.boundingBox()).width > 0);
  const areaResults = renter.locator(areaHash);
  await areaResults.getByRole('link', { name: /回地圖查看概略區域/ }).click();
  assert.equal(await marker.evaluate(node => node === document.activeElement), true);
  await areaResults.locator('.r-map-listing').click();
  await renter.getByTestId('listing-detail').waitFor();
  assert.equal(new URL(renter.url()).searchParams.get('bbox'), initialBounds);
  assert.equal(new URL(renter.url()).searchParams.get('rentMax'), '20001');
  await renter.getByRole('link', { name: /回到地圖找房/ }).click();
  await marker.and(renter.locator('[aria-current="location"]')).waitFor();
  assert.equal(new URL(renter.url()).hash, areaHash);
  assert.equal(await marker.getAttribute('aria-current'), 'location');
  await viewport.scrollIntoViewIfNeeded();
  const box = await viewport.boundingBox();
  assert.ok(box);
  const touch = await renter.context().newCDPSession(renter);
  const x = Math.round(box.x + box.width / 4), y = Math.round(box.y + box.height / 4);
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 60, y: y + 10 }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.notEqual(await boundsInput.inputValue(), initialBounds);
  assert.equal(await renter.locator('[data-map-previous]').isVisible(), true);
  await touch.detach();
  await renter.getByRole('button', { name: '取消範圍調整' }).click();
  assert.equal(await boundsInput.inputValue(), initialBounds);
  assert.equal(await renter.locator('[data-map-previous]').isVisible(), false);
  assert.equal(await viewport.evaluate(node => node === document.activeElement), true);
  await renter.keyboard.press('ArrowRight');
  const searchedBounds = await boundsInput.inputValue();
  assert.notEqual(searchedBounds, initialBounds);
  await Promise.all([renter.waitForURL(url => url.searchParams.get('bbox') === searchedBounds),
    renter.getByRole('button', { name: '搜尋此區域' }).click()]);
  assert.equal(new URL(renter.url()).searchParams.get('rentMax'), '20001');
  assert.equal(new URL(renter.url()).searchParams.get('sort'), 'RENT_ASC');
  const filterPanel = renter.locator('.r-map-filters');
  await filterPanel.locator(':scope > summary').click();
  await filterPanel.locator('input[name="rentMax"]').fill('21000');
  await Promise.all([renter.waitForURL(url => url.searchParams.get('rentMax') === '21000'),
    filterPanel.getByRole('button', { name: '搜尋地圖' }).click()]);
  assert.equal(new URL(renter.url()).searchParams.get('bbox'), searchedBounds);
  await filterPanel.locator(':scope > summary').click();
  await filterPanel.getByRole('combobox', { name: '想住的縣市' }).selectOption(fixture.draft.address.cityCode);
  await Promise.all([renter.waitForURL(url => url.searchParams.get('cityCode') === fixture.draft.address.cityCode),
    filterPanel.getByRole('button', { name: '搜尋地圖' }).click()]);
  assert.equal(new URL(renter.url()).searchParams.has('bbox'), false);
  assert.equal(new URL(renter.url()).searchParams.get('rentMax'), '21000');
  assert.equal((await renter.goto(`${origin}/map?bbox=invalid&rentMax=20001`)).status(), 400);
  await renter.getByRole('heading', { name: '請確認地圖的範圍與條件' }).waitFor();
  await Promise.all([renter.waitForURL(url => !url.searchParams.has('bbox')),
    renter.getByRole('button', { name: '搜尋地圖' }).click()]);
  await marker.waitFor();
  const renterWithoutScript = await browser.newPage({ viewport: { width: 320, height: 700 }, javaScriptEnabled: false, httpCredentials });
  try {
    assert.equal((await renterWithoutScript.goto(`${origin}/map?rentMax=20001`)).status(), 200);
    assert.equal(await renterWithoutScript.locator('[data-map-form]').isVisible(), false);
    assert.equal(await renterWithoutScript.locator('.r-map-listing').isVisible(), true);
    assert.ok(await renterWithoutScript.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    assert.equal(await renterWithoutScript.getByRole('link', { name: '以相同條件看列表' }).getAttribute('href'), '/search?rentMax=20001');
  } finally {
    await renterWithoutScript.close();
  }
  await renter.goto(`${origin}/search?rentMax=20001`);
  await renter.getByTestId("search-results").getByRole("link", { name: new RegExp(fixture.draft.title) }).first().click();
  await renter.getByTestId("listing-detail").waitFor();
  assert.match(await renter.getByRole('link', { name: /回到找房/ }).getAttribute('href'), /rentMax=20001/);
  await renter.waitForFunction(() => document.querySelector('.r-photo-main img')?.naturalWidth > 0);
  assert.equal(await renter.locator('.r-photo-grid .r-photo-open').count(), 3);
  await renter.getByRole('button', { name: '開啟第1張房源照片' }).click();
  await renter.getByTestId('photo-dialog').waitFor();
  const viewedPhotos = new Set();
  for (let index = 0; index < fixture.images.length; index++) {
    if (index > 0) await renter.getByRole('button', { name: '下一張', exact: true }).click();
    await renter.waitForFunction(position => {
      const image = document.querySelector('[data-photo-large]');
      return document.querySelector('[data-photo-position]')?.textContent === position && image?.complete && image.naturalWidth > 0;
    }, `${index + 1}／${fixture.images.length}`);
    viewedPhotos.add(await renter.locator('[data-photo-large]').getAttribute('src'));
  }
  assert.equal(viewedPhotos.size, fixture.images.length);
  const publicDetailUrl = `${origin}/api/v1/listings/${publicListing.publicId}`;
  const visibleDetail = await renter.request.get(publicDetailUrl, { headers: stagingHeaders });
  assert.equal(visibleDetail.status(), 200);
  const { images } = (await visibleDetail.json()).data.listing;
  assert.deepEqual(new Set(images.map(image => image.displayPath)), viewedPhotos);
  const publicImagePaths = images.flatMap(image => [image.displayPath, image.thumbnailPath]);
  assert.equal(new Set(publicImagePaths).size, fixture.images.length * 2);
  await renter.keyboard.press('Escape');
  const about = renter.locator('#r-listing-about');
  await about.getByText('8.5 坪（室內實際使用）', { exact: true }).waitFor();
  await about.getByText('4 層', { exact: true }).waitFor();
  await about.getByText('1 個月', { exact: true }).waitFor();
  await about.getByText('不可以', { exact: true }).waitFor();
  await about.getByText('床', { exact: true }).waitFor();
  const fees = renter.locator('#r-listing-fees');
  await fees.getByText('水電、瓦斯與網路', { exact: true }).waitFor();
  await fees.getByText('含在租金內', { exact: true }).first().waitFor();
  assert.ok((await renter.locator("body").innerText()).includes("10,001"));
  const detailHtml = await renter.content();
  assert.ok(!detailHtml.includes(fixture.draft.address.addressLine));
  assert.ok(!detailHtml.includes(fixture.draft.address.roomNumber));
  assert.ok(!detailHtml.includes(fixture.draft.contactLine));
  assert.ok(await renter.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await renter.getByTestId("contact-open").click();
  await renter.getByTestId("contact-dialog").getByText(fixture.draft.contactPhone, { exact: true }).waitFor();
  await renter.keyboard.press("Escape");
  assert.ok(await renter.getByTestId("contact-dialog").isHidden());
  if (screenshotDirectory) {
    await mkdir(screenshotDirectory, { recursive: true });
    await publisher.screenshot({ path: join(screenshotDirectory, "publisher-desktop.png"), fullPage: true });
    await renter.screenshot({ path: join(screenshotDirectory, "renter-mobile.png"), fullPage: true });
  }
  await reviewer.locator("[data-review-refresh]").click();
  await reviewer.getByText(/已公開 · 版本/).waitFor();
  await recordReview("撤銷結果", "照片使用權", "isolated-publication-image-rights-revoked", "已撤銷");
  const guarded = renter.waitForResponse(response => response.url().includes(`/api/v1/listings/${listing.publicId}`) && response.status() === 503);
  await renter.getByTestId("contact-open").click();
  await guarded;
  await renter.getByTestId("contact-dialog").locator("[data-contact-status]").filter({ hasText: /目前|暫時/ }).waitFor();
  assert.ok(await renter.locator("[data-contact-confirm]").isHidden());
  assert.equal((await renter.reload()).status(), 503);

  publisher.once("dialog", dialog => dialog.accept());
  await publisher.getByRole("button", { name: "下架至封存", exact: true }).click();
  await publisher.getByText("狀態已更新為已封存。", { exact: true }).waitFor();
  assert.equal((await renter.reload()).status(), 404);
  assert.equal((await renter.request.get(publicDetailUrl, { headers: stagingHeaders })).status(), 404);
  for (const path of publicImagePaths) {
    const response = await renter.request.get(new URL(path, origin).href, { headers: stagingHeaders });
    assert.equal(response.status(), 404, path);
  }
  const archivedSearch = await renter.request.get(`${origin}/api/v1/listings`, {
    headers: stagingHeaders, params: { cityCode: address.cityCode },
  });
  assert.equal(archivedSearch.status(), 200);
  assert.deepEqual((await archivedSearch.json()).data.items, []);

  assert.deepEqual(pageErrors, []);
  console.log("PASS: isolated publisher draft validation, scoped review, manual and storage publication checks, mobile renter, map and fees, publication review revocation, archive withdrawal");
} finally {
  await browser?.close();
  if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await fixture.close();
}
