import { randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { createAccountRecoveryLimiter } from "../modules/accounts/recovery-limiter.js";
import { createAuthControllers } from "../modules/auth/auth.controller.js";
import { createAuthService } from "../modules/auth/auth.service.js";
import { requireAuth, type AuthenticatedSession } from "../modules/auth/require-auth.js";
import { createSessionService, sessionLifetimeSeconds } from "../modules/auth/session.service.js";

function cookie(req: Request, name: string) {
  const matches = (req.get("cookie") ?? "").split(";").map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
  return matches.length === 1 ? matches[0]!.slice(name.length + 1) : undefined;
}

const safeToken = /^[A-Za-z0-9_-]{43}$/;

export function createWebSession(db: PrismaClient, origin: string, canOpenStagingReview?: (auth: AuthenticatedSession) => Promise<boolean>) {
  const url = new URL(origin);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.origin !== origin || (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))) {
    throw new Error("WEB_ORIGIN must be an HTTPS origin or an HTTP loopback origin");
  }
  const secure = url.protocol === "https:";
  const sessionCookie = secure ? "__Host-xinan-session" : "xinan-dev-session";
  const csrfCookie = secure ? "__Host-xinan-csrf" : "xinan-dev-csrf";
  const cookieOptions = { path: "/", secure, sameSite: "lax" as const };
  const sessions = createSessionService(db, sessionLifetimeSeconds());
  const verifier = requireAuth(sessions);
  const router = Router();

  function setCsrf(req: Request, res: Response, rotate = false) {
    const prior = cookie(req, csrfCookie);
    if (!rotate && prior && safeToken.test(prior)) return;
    res.cookie(csrfCookie, randomBytes(32).toString("base64url"), cookieOptions);
  }

  function isCsrfValid(req: Request, res: Response) {
    const provided = req.get("x-csrf-token"), expected = cookie(req, csrfCookie);
    if (req.get("origin") === origin && provided && expected && safeToken.test(provided) && safeToken.test(expected) &&
      timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) return true;
    res.setHeader("Cache-Control", "no-store");
    res.status(403).json({ error: { code: "INVALID_WEB_ORIGIN", message: "請重新載入信安，確認後再送出" } });
    return false;
  }

  // Scope the alias to the same application. The service still verifies actual
  // ownership, logouts and account state through its existing auth middleware.
  const cookieBridge: RequestHandler = (req, res, next) => {
    if (req.get("authorization")) { next(); return; }
    const token = cookie(req, sessionCookie);
    if (!token || !safeToken.test(token)) { next(); return; }
    if (req.method !== "GET" && req.method !== "HEAD" && !isCsrfValid(req, res)) return;
    req.headers.authorization = `Bearer ${token}`;
    next();
  };

  // Local web rate protection. A multi-instance release needs a shared budget.
  const attempts = createAccountRecoveryLimiter({ maxAttempts: 12, windowMs: 60_000, maxKeys: 4096, previewTtlMs: 60_000 }, () => new Date());
  const checkBrowser: RequestHandler = (req, res, next) => { if (isCsrfValid(req, res)) next(); };
  const throttle: RequestHandler = (req, res, next) => {
    const email = typeof req.body?.email === "string" ? req.body.email.slice(0, 254) : "anonymous";
    if (attempts.consume(req.ip ?? req.socket.remoteAddress ?? "unknown", email)) { next(); return; }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Retry-After", "60");
    res.status(429).json({ error: { code: "TRY_AGAIN_LATER", message: "操作次數過多，請稍後再試" } });
  };
  const controllers = createAuthControllers(createAuthService(db), sessions, (res, user, session) => {
    res.cookie(sessionCookie, session.token, { ...cookieOptions, httpOnly: true, expires: session.expiresAt });
    setCsrf(res.req, res, true);
    res.json({ data: { user, expiresAt: session.expiresAt } });
  });
  router.get("/me", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    setCsrf(req, res);
    const token = cookie(req, sessionCookie);
    const current = token ? await sessions.authenticate(token) : null;
    if (!current && token) res.clearCookie(sessionCookie, { ...cookieOptions, httpOnly: true });
    const stagingReviewAvailable = current && canOpenStagingReview && await canOpenStagingReview(current).catch(() => false);
    res.json({ data: { user: current?.user ?? null, ...(stagingReviewAvailable ? { stagingReviewAvailable: true } : {}) } });
  });
  router.post("/register", checkBrowser, throttle, controllers.register);
  router.post("/login", checkBrowser, throttle, controllers.login);
  router.post("/logout", checkBrowser, cookieBridge, verifier, (req, res, next) => {
    res.clearCookie(sessionCookie, { ...cookieOptions, httpOnly: true });
    setCsrf(req, res, true);
    return controllers.logout(req, res, next);
  });
  return { router, cookieBridge, setCsrf };
}
