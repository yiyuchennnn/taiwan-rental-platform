import { randomUUID } from "node:crypto";
import { createPublicationEvidenceReader, type PublicationEvidenceReader, type PublicationSafetyReader } from "./modules/listings/publication-evidence.js";
import { createStagingPublicationSafetyReader, createStagingReviewVerificationReader } from "./modules/listings/staging-review.service.js";
import { createPublicListingRouter } from "./modules/listings/public-listing.routes.js";
import { createPublicSearchRouter } from "./modules/listings/public-search.routes.js";
import { createContentCommandRouter } from "./modules/listings/content-command.routes.js";
import express, { type ErrorRequestHandler } from "express";
import cors from "cors";
import helmet from "helmet";
import type { PrismaClient } from "@prisma/client";
import { createAuthRouter } from "./modules/auth/auth.router-factory.js";
import { createAccountRouter } from "./modules/accounts/account.routes.js";
import { createArticleDraftRouter, createPublicArticleRouter } from "./modules/articles/article-draft.routes.js";
import type { ArticleReleaseSource } from "./modules/articles/article-publication.service.js";
import type { AccountOptions } from "./modules/accounts/account.service.js";
import { createDraftRouter } from "./modules/listings/draft.routes.js";
import { createDraftMediaRouter } from "./modules/media/draft-media.routes.js";
import type { MediaDependencies } from "./modules/media/draft-media.service.js";
import { attachWeb, type WebOptions } from "./web/web-app.js";
import { requireStagingAccess } from "./web/staging-access.js";
import type { PublicMapSourceSelection } from "./modules/listings/public-map.schema.js";
import { reportUnavailableRequest, type RequestFailureReporter } from "./lib/request-diagnostics.js";

/** One composition shared by runtime and integration tests; no database singleton here. */
export function createApp(db: PrismaClient, media?: MediaDependencies, evidence?: PublicationEvidenceReader,
  options: {
    searchCursorSecret?: Buffer;
    account?: AccountOptions;
    web?: WebOptions;
    stagingPublicationSafety?: PublicationSafetyReader;
    publicMapSource?: PublicMapSourceSelection;
    articleRelease?: ArticleReleaseSource;
    reportRequestFailure?: RequestFailureReporter;
  } = {}) {
  const web = options.web;
  const reviewCase = web?.stagingReview;
  if (reviewCase?.publicationReview && (evidence || options.stagingPublicationSafety)) {
    throw new Error("Staging publication review requires a single evidence source");
  }
  const caseSafety = reviewCase?.publicationReview && media?.readEffectiveLimit
    ? createStagingPublicationSafetyReader(reviewCase, media) : undefined;
  const stagingSafety = caseSafety ?? options.stagingPublicationSafety;
  let publicationEvidence = evidence;
  if (stagingSafety) {
    if (web?.staging !== true || !web.stagingAccessPassword || !reviewCase) {
      throw new Error("Staging publication requires a review case with private staging access");
    }
    if (evidence) throw new Error("Staging publication requires a single evidence source");
    publicationEvidence = createPublicationEvidenceReader(
      createStagingReviewVerificationReader(reviewCase),
      stagingSafety,
    );
  }
  const app = express();
  app.use(helmet());
  app.use((_req,res,next) => { res.setHeader("X-Request-Id",randomUUID()); next(); });
  if (options.web?.stagingAccessPassword !== undefined) {
    if (options.web.staging !== true) throw new Error("Staging access credentials require an explicit staging environment");
    app.use(requireStagingAccess(options.web.stagingAccessPassword));
  }
  app.use(cors({ origin: "http://localhost:5173" })); // Development origin; production deployment is not configured.
  app.use(express.json({ limit: "1mb" }));
  if (options.web) attachWeb(app, db, options.web, publicationEvidence, options.searchCursorSecret,
    options.publicMapSource, options.articleRelease, options.reportRequestFailure);
  app.get("/api/v1/health", (_req, res) => {
    res.status(200).json({ status: "ok", service: "taiwan-rental-api", timestamp: new Date().toISOString() });
  });
  app.get("/api/v1/readiness", async (_req,res) => {
    res.setHeader("Cache-Control","no-store");
    try {
      await db.user.findFirst({ select: { accountState: true, accountRevision: true } });
      await db.listing.findFirst({select:{revision:true,publicId:true,publicationHistory:true}});
      await db.contentOperation.findFirst({select:{id:true}});
      await db.listingPreview.findFirst({select:{id:true,contextDigest:true,revision:true}});
      await db.city.findFirst({select:{publicationPolicy:true}});
      await db.listingPublication.findFirst({select:{revision:true}});
      await db.contentEvent.findFirst({select:{id:true}});
      await db.articleDraft.findFirst({ select: { id: true, publicId: true, archiveReason: true } });
      await db.articlePublication.findFirst({ select: { articleId: true, accountRevision: true } });
      await db.accountLifecycleEvent.findFirst({ select: { affectedArticleIds: true } });
      if (reviewCase?.publicationReview) {
        await db.listingVerificationDecision.findFirst({ where: { kind: "PUBLICATION_PRIVACY" }, select: { id: true } });
      }
      if (options.publicMapSource) await db.publicMapRelease.findFirst({ select: { authority: true, revision: true } });
      if (media?.authorizeCapacity) {
        await db.mediaUpload.findFirst({ select: { formalBytes: true } });
        await db.mediaReplacement.findFirst({ select: { uploadId: true } });
      }
      const publication = Boolean(caseSafety && reviewCase && Date.parse(reviewCase.expiresAt) > Date.now());
      res.json({data:{database:"READY",schema:"READY",capabilities:{draftCommands:true,imageUpload:Boolean(media?.authorizeCapacity),publication}}});
    } catch {
      const code = "DEPENDENCIES_UNAVAILABLE";
      reportUnavailableRequest(options.reportRequestFailure, res, { operation: "readiness", phase: "database_schema", code });
      res.status(503).json({ error: { code, message: "必要資料庫或資料結構尚未就緒" } });
    }
  });
  app.use("/api/v1/listings", createPublicSearchRouter(db, publicationEvidence, options.searchCursorSecret, options.publicMapSource));
  app.use("/api/v1/listings", createPublicListingRouter(db,media,publicationEvidence));
  app.use("/api/v1/articles", createPublicArticleRouter(db, options.articleRelease));
  app.use("/api/v1/me", createArticleDraftRouter(db, options.articleRelease));
  app.use("/api/v1/me", createContentCommandRouter(db,publicationEvidence));
  app.use("/api/v1/auth", createAuthRouter(db));
  app.use("/api/v1/account", createAccountRouter(db, options.account));
  app.use("/api/v1/drafts/:id/images", createDraftMediaRouter(db, media));
  app.use("/api/v1/drafts", createDraftRouter(db));
  app.use((_req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "API endpoint not found" } }));
  const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
    if (res.headersSent) { next(error); return; }
    const parserErrors: Record<string, { status: number; code: string; message: string }> = {
      "entity.too.large": { status: 413, code: "PAYLOAD_TOO_LARGE", message: "請求內容超過允許大小" },
      "entity.parse.failed": { status: 400, code: "VALIDATION_ERROR", message: "JSON 格式不正確" },
      "encoding.unsupported": { status: 415, code: "UNSUPPORTED_ENCODING", message: "不支援此內容編碼" },
      "charset.unsupported": { status: 415, code: "UNSUPPORTED_CHARSET", message: "不支援此字元編碼" },
      "request.aborted": { status: 400, code: "REQUEST_ABORTED", message: "請求未完整傳送" },
      "request.size.invalid": { status: 400, code: "INVALID_REQUEST_SIZE", message: "請求大小不正確" },
    };
    // Match known parser errors, never trust an arbitrary exception's status/message.
    const failure = Object.hasOwn(parserErrors, error?.type) ? parserErrors[error.type] : undefined;
    res.setHeader("Cache-Control", "no-store");
    if (failure) { res.status(failure.status).json({ error: { code: failure.code, message: failure.message } }); return; }
    res.status(500).json({ error: { code: "INTERNAL_SERVER_ERROR", message: "伺服器發生錯誤，請稍後再試" } });
  };
  app.use(errorHandler);
  return app;
}
