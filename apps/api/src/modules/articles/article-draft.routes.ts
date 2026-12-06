import { Router, type RequestHandler } from "express";
import { z, ZodError } from "zod";
import type { PrismaClient } from "@prisma/client";
import { requireAuth, type AuthenticatedSession } from "../auth/require-auth.js";
import { createSessionService, sessionLifetimeSeconds } from "../auth/session.service.js";
import { ArticleDraftError, createArticleDraftService } from "./article-draft.service.js";
import { createPublicArticleService, type ArticleReleaseSource } from "./article-publication.service.js";
import { publicArticleListSchema } from "./article-draft.schema.js";
import { revisionSchema } from "../listings/content-command.schema.js";

const endpoint = (fn: RequestHandler): RequestHandler => async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  try { await fn(req, res, next); }
  catch (error) {
    if (error instanceof ZodError) res.status(400).json({ error: {
      code: "VALIDATION_ERROR", message: "請求格式不正確",
      details: error.issues.map(issue => ({ path: issue.path.join("."), reason: issue.code })),
    } });
    else if (error instanceof ArticleDraftError) res.status(error.status).json({ error: { code: error.code, message: error.message } });
    else next(error);
  }
};
const target = (req: Parameters<RequestHandler>[0]) => z.uuid().parse(req.params.id);
const coverRevisionQuery = z.object({ revision: z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(revisionSchema) }).strict();

/** Mount at /api/v1/me; every route is authenticated, private and no-store. */
export function createArticleDraftRouter(db: PrismaClient, source?: ArticleReleaseSource) {
  const router = Router(), service = createArticleDraftService(db, undefined, source);
  router.use(["/articles", "/article-operations"], requireAuth(createSessionService(db, sessionLifetimeSeconds())));
  const auth = (res: Parameters<RequestHandler>[1]) => res.locals.auth as AuthenticatedSession;
  const key = (req: Parameters<RequestHandler>[0]) => {
    if (!req.get("Idempotency-Key")) throw new ArticleDraftError(400, "IDEMPOTENCY_KEY_REQUIRED", "請提供操作識別碼");
    return z.uuidv4().parse(req.get("Idempotency-Key"));
  };
  const revision = (body: unknown) => {
    if (!body || typeof body !== "object" || !Object.hasOwn(body, "expectedRevision"))
      throw new ArticleDraftError(400, "REVISION_REQUIRED", "請提供目前內容版本");
  };
  router.post("/articles", endpoint(async (req, res) => res.status(201).json({ data: {
    operation: await service.create(auth(res), key(req), req.body),
  } })));
  router.get("/articles", endpoint(async (req, res) => res.json({ data: await service.list(auth(res), req.query) })));
  router.get("/articles/:id", endpoint(async (req, res) => res.json({ data: { article: await service.read(auth(res), target(req)) } })));
  router.post("/articles/:id/preview", endpoint(async (req, res) => {
    revision(req.body);
    res.json({ data: { preview: await service.preview(auth(res), target(req), req.body) } });
  }));
  router.get("/articles/:id/cover", endpoint(async (req, res) => {
    const { revision } = coverRevisionQuery.parse(req.query);
    const bytes = await service.cover(auth(res), target(req), revision);
    res.type("image/webp").send(bytes);
  }));
  router.post("/articles/:id/publish", endpoint(async (req, res) => {
    revision(req.body);
    res.json({ data: { operation: await service.publish(auth(res), target(req), key(req), req.body) } });
  }));
  router.patch("/articles/:id/work-version", endpoint(async (req, res) => {
    revision(req.body);
    res.json({ data: { operation: await service.save(auth(res), target(req), key(req), req.body) } });
  }));
  router.post("/articles/:id/transitions", endpoint(async (req, res) => {
    revision(req.body);
    res.json({ data: { operation: await service.transition(auth(res), target(req), key(req), req.body) } });
  }));
  router.get("/article-operations/:id", endpoint(async (req, res) => res.json({ data: {
    operation: await service.operation(auth(res), target(req)),
  } })));
  return router;
}

/** Mount at /api/v1/articles. Public detail, feed and covers use the same guard. */
export function createPublicArticleRouter(db: PrismaClient, source?: ArticleReleaseSource) {
  const router = Router(), service = createPublicArticleService(db, source);
  router.get("/", endpoint(async (req, res) => res.json({ data: publicArticleListSchema.parse(await service.list(req.query)) })));
  router.get("/:id", endpoint(async (req, res) => res.json({ data: { article: await service.read(target(req)) } })));
  router.get("/:id/cover", endpoint(async (req, res) => {
    const bytes = await service.cover(target(req));
    res.type("image/webp").send(bytes);
  }));
  return router;
}
