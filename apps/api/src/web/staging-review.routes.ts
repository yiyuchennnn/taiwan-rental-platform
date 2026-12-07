import { Router, type RequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { ZodError } from "zod";
import { requireAuth, type AuthenticatedSession } from "../modules/auth/require-auth.js";
import { createSessionService, sessionLifetimeSeconds } from "../modules/auth/session.service.js";
import { createStagingReviewService, StagingReviewError, type StagingReviewConfig } from "../modules/listings/staging-review.service.js";

export function createStagingReviewRouter(db: PrismaClient, config: StagingReviewConfig) {
  const router = Router();
  const service = createStagingReviewService(db, config);
  router.use(requireAuth(createSessionService(db, sessionLifetimeSeconds())));

  const endpoint = (action: (auth: AuthenticatedSession, body: unknown) => ReturnType<typeof service.read>): RequestHandler => async (req, res, next) => {
    const auth = res.locals.auth as AuthenticatedSession;
    try {
      if (auth.user.id !== config.reviewerUserId) {
        res.status(404).json({ error: { code: "STAGING_REVIEW_NOT_FOUND", message: "找不到可查核的預備案件" } });
        return;
      }
      res.json({ data: await action(auth, req.body) });
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ error: { code: "VALIDATION_ERROR", message: "請核對查核輸入與確認項目" } });
      } else if (error instanceof StagingReviewError) {
        if (error.status === 429) res.setHeader("Retry-After", "60");
        res.status(error.status).json({ error: { code: error.code, message: error.message } });
      } else next(error);
    }
  };
  router.get("/", endpoint(auth => service.read(auth)));
  router.post("/decisions", endpoint((auth, body) => service.decide(auth, body)));
  return router;
}
