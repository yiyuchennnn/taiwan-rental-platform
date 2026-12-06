import { Router, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { ZodError } from "zod";
import { createSessionService, sessionLifetimeSeconds } from "../auth/session.service.js";
import { requireAuth, type AuthenticatedSession } from "../auth/require-auth.js";
import { AccountError, createAccountService, type AccountOptions } from "./account.service.js";

/** Mount at /api/v1/account. No provider credentials or approval bypass flags are
 * accepted from HTTP. Defaults deliberately leave pause/recovery unavailable. */
export function createAccountRouter(db: PrismaClient, options: AccountOptions = {}) {
  const router = Router(), service = createAccountService(db, options);
  const active = requireAuth(createSessionService(db, sessionLifetimeSeconds()));
  const auth = (res: Parameters<RequestHandler>[1]) => res.locals.auth as AuthenticatedSession;
  const peer = (req: Parameters<RequestHandler>[0]) => req.ip ?? req.socket.remoteAddress ?? "unknown";
  const endpoint = (action: RequestHandler): RequestHandler => async (req, res, next) => {
    try { await action(req, res, next); }
    catch (error) {
      if (error instanceof ZodError) res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "請求格式不正確" } });
      else if (error instanceof AccountError) {
        if (error.status === 429 && options.recoveryLimits) res.setHeader("Retry-After", String(Math.ceil(options.recoveryLimits.windowMs / 1000)));
        res.status(error.status).json({ error: { code: error.code, message: error.message } });
      } else next(error);
    }
  };
  router.use((_req, res, next) => { res.setHeader("Cache-Control", "no-store"); next(); });
  router.get("/", active, endpoint(async (_req, res) => { res.json({ data: await service.status(auth(res)) }); }));
  router.post("/pause/preview", active, endpoint(async (req, res) => {
    if (Object.keys(req.body ?? {}).length) { res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "預覽不接受指定帳戶或核准事實" } }); return; }
    res.json({ data: await service.preview(auth(res), peer(req)) });
  }));
  router.post("/pause", active, endpoint(async (req, res) => {
    res.json({ data: await service.pause(auth(res), req.get("Idempotency-Key") ?? "", req.body, peer(req)) });
  }));
  router.post("/recovery/status", endpoint(async (req, res) => { res.json({ data: await service.recoveryStatus(req.body, peer(req)) }); }));
  router.post("/resume", endpoint(async (req, res) => { res.json({ data: await service.resume(req.get("Idempotency-Key") ?? "", req.body, peer(req)) }); }));
  return router;
}
