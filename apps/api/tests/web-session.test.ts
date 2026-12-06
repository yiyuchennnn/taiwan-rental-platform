import { randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createStagingPublicationFixture } from "./helpers/staging-publication.js";

const origin = "http://127.0.0.1:4011";
let fixture: Awaited<ReturnType<typeof createStagingPublicationFixture>>;
beforeAll(async () => { fixture = await createStagingPublicationFixture(); });
afterAll(async () => { await fixture?.close(); });

function csrfFrom(res: { headers: Record<string, string | string[] | undefined> }) {
  const cookies = res.headers["set-cookie"];
  const token = Array.isArray(cookies) && cookies.map(value => /^xinan-dev-csrf=([A-Za-z0-9_-]{43});/.exec(value)).find(Boolean)?.[1];
  if (!token) throw new Error("Missing browser CSRF token");
  return token;
}

test("same-origin web login keeps the bearer off browser JS and protects API writes with CSRF", async () => {
  const app = fixture.createApplication({ web: { origin, staging: true } });
  const browser = request.agent(app);
  const start = await browser.get("/web/auth/me").expect(200);
  const csrf = csrfFrom(start);
  const user = { email: `${randomUUID()}@${fixture.emailDomain}`, password: "TestOnlyBrowserPassword123!" };
  await browser.post("/web/auth/register").set("Origin", "https://example.test").set("X-CSRF-Token", csrf).send(user).expect(403);
  await browser.post("/web/auth/register").set("Origin", origin).set("X-CSRF-Token", csrf).send(user).expect(201);
  const login = await browser.post("/web/auth/login").set("Origin", origin).set("X-CSRF-Token", csrf).send(user).expect(200);
  expect(login.body.data).not.toHaveProperty("accessToken");
  expect(login.headers["set-cookie"]).toContainEqual(expect.stringMatching(/^xinan-dev-session=.*HttpOnly.*SameSite=Lax/));
  const rotated = csrfFrom(login);
  expect(rotated).not.toBe(csrf);
  await browser.get("/api/v1/me/listings").expect(200);
  const create = () => browser.post("/api/v1/me/listings").set("Idempotency-Key", randomUUID()).set("Origin", origin).send({ draft: {} });
  await create().expect(403);
  await create().set("X-CSRF-Token", rotated).expect(201);
  await browser.post("/web/auth/logout").set("Origin", origin).set("X-CSRF-Token", rotated).expect(204);
  await browser.get("/api/v1/me/listings").expect(401);
});

test("preview shell is private and public search renders HTML without cookie or private content", async () => {
  const http = request(fixture.createApplication({ web: { origin, staging: true } }));
  const search = await http.get("/search?q=&cityCode=&districtCode=&rentMin=&rentMax=&sort=NEWEST").expect(200);
  expect(search.text).toContain('name="robots" content="noindex,nofollow"');
  expect(search.text).toContain('lang="zh-Hant"');
  expect(search.headers["set-cookie"]).toBeUndefined();
  expect(search.text).not.toContain(fixture.draft.address.addressLine);
  const editor = await http.get("/publisher").expect(200);
  expect(editor.headers["cache-control"]).toBe("no-store");
  expect(editor.text).toContain("publisher-root");
});

test("protected staging keeps health public and requires its own credential on pages, assets and APIs", async () => {
  const stagingAccessPassword = randomBytes(24).toString("base64url");
  const http = request(fixture.createApplication({ web: { origin, staging: true, stagingAccessPassword } }));
  await http.get("/api/v1/health").expect(200);
  await http.head("/api/v1/health").expect(200);
  for (const path of ["/", "/search", "/assets/site.js", "/api/v1/readiness", "/api/v1/listings"]) {
    const response = await http.get(path).expect(401).expect("WWW-Authenticate", /Basic realm/);
    expect(response.body.error.code).toBe("STAGING_ACCESS_REQUIRED");
    expect(response.headers["cache-control"]).toContain("no-store");
  }
  await http.post("/api/v1/auth/register").type("json").send("{").expect(401);
  await http.get("/").auth("xinan-staging", "incorrect").expect(401);
  await http.get("/assets/site.js").auth("xinan-staging", stagingAccessPassword).expect(200).expect("Cache-Control", /no-store/);
  await http.get("/api/v1/readiness").set("X-Staging-Access", stagingAccessPassword).expect(200);
  expect(() => fixture.createApplication({ web: { origin, stagingAccessPassword } })).toThrow("explicit staging");
});

test("staging access preserves browser CSRF, session cookies and trusted automation Bearer authentication", async () => {
  const stagingAccessPassword = randomBytes(24).toString("base64url");
  const app = fixture.createApplication({ web: { origin, staging: true, stagingAccessPassword } });
  const browser = request.agent(app);
  const basic = `Basic ${Buffer.from(`xinan-staging:${stagingAccessPassword}`).toString("base64")}`;
  const start = await browser.get("/web/auth/me").set("Authorization", basic).expect(200);
  const csrf = csrfFrom(start);
  const user = { email: `${randomUUID()}@${fixture.emailDomain}`, password: "IsolatedBrowserPassword123!" };
  await browser.post("/web/auth/register").set("Authorization", basic).set("Origin", origin).set("X-CSRF-Token", csrf).send(user).expect(201);
  const login = await browser.post("/web/auth/login").set("Authorization", basic).set("Origin", origin).set("X-CSRF-Token", csrf).send(user).expect(200);
  const nextCsrf = csrfFrom(login);
  const create = () => browser.post("/api/v1/me/listings").set("Authorization", basic).set("Origin", origin).set("Idempotency-Key", randomUUID()).send({ draft: {} });
  await create().expect(403);
  await create().set("X-CSRF-Token", nextCsrf).expect(201);
  const http = request(app);
  const apiLogin = await http.post("/api/v1/auth/login").set("X-Staging-Access", stagingAccessPassword).send(user).expect(200);
  const bearer = `Bearer ${apiLogin.body.data.accessToken}`;
  await http.get("/api/v1/me/listings").set("Authorization", bearer).expect(401);
  await http.get("/api/v1/me/listings").set("Authorization", bearer).set("X-Staging-Access", stagingAccessPassword).expect(200);
});
