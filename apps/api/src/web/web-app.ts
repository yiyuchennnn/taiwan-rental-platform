import { statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import express, { type Express, type Request, type Response } from "express";
import type { PrismaClient } from "@prisma/client";
import { ZodError, z } from "zod";
import type { PublicationEvidenceReader } from "../modules/listings/publication-evidence.js";
import { createPublicSearchService } from "../modules/listings/public-search.service.js";
import { createPublicMapService } from "../modules/listings/public-map.service.js";
import type { PublicMapSourceSelection } from "../modules/listings/public-map.schema.js";
import { ArticleDraftError, createPublicArticleService, type ArticleReleaseSource } from "../modules/articles/article-publication.service.js";
import { readPublicListingDetail } from "../modules/listings/public-listing.service.js";
import { DraftError } from "../modules/listings/draft.service.js";
import { createWebSession } from "./web-session.js";
import { createStagingReviewRouter } from "./staging-review.routes.js";
import { createStagingReviewService, type StagingReviewConfig } from "../modules/listings/staging-review.service.js";
import { reportUnavailableRequest, type RequestFailurePhase, type RequestFailureReporter } from "../lib/request-diagnostics.js";

export interface WebOptions {
  origin: string;
  staging?: boolean;
  stagingAccessPassword?: string;
  stagingReview?: StagingReviewConfig;
}

const webRoot = fileURLToPath(new URL("../../../web/", import.meta.url));
const initialMapBounds = "117.9,21.7,122.3,26.5";
const escape = (text: string) => text.replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
})[char]!);

type Page = "renter" | "publisher" | "article" | "article-reader" | "staging-review";

function shell(title: string, body: string, page: Page, staging: boolean, articlesEnabled: boolean) {
  const style = page === "article" ? "article-workspace" : page;
  return `<!doctype html>
<html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}｜信安</title>
${page === "publisher" || page === "article" || staging ? '<meta name="robots" content="noindex,nofollow">' : ""}
<link rel="stylesheet" href="/assets/site.css"><link rel="stylesheet" href="/assets/${style}.css">
<link rel="icon" href="data:,">${page === "article-reader" ? "" : `<script type="module" src="/assets/${page === "renter" ? "renter" : "site"}.js"></script>`}</head>
<body><a class="skip-link" href="#main-content">跳到主要內容</a>
${staging ? '<div class="site-stage">預備演練・此處房源與聯絡資料僅供驗收</div>' : ""}
<header class="site-header"><div class="site-nav"><a href="/" class="site-brand" aria-label="信安首頁"><span class="brand-mark" aria-hidden="true">信</span>信安<span class="brand-label">租屋</span></a>
<nav aria-label="主要導覽"><a href="/search">找房</a><a href="/map">地圖找房</a>${articlesEnabled ? `<a href="/articles"${page === "article-reader" ? ' aria-current="page"' : ""}>租屋文章</a>` : ""}<a class="site-action" href="/publisher">刊登工作台</a></nav></div></header>
<main id="main-content" tabindex="-1" data-page="${page}">${body}</main>
<footer class="site-footer"><div><a href="/">信安租屋</a><a href="/search">探索房源</a></div></footer></body></html>`;
}

export function attachWeb(
  app: Express,
  db: PrismaClient,
  options: WebOptions,
  evidence?: PublicationEvidenceReader,
  cursorSecret?: Buffer,
  mapSource?: PublicMapSourceSelection,
  articleRelease?: ArticleReleaseSource,
  reportRequestFailure?: RequestFailureReporter,
) {
  const { origin, staging = false } = options;
  if (options.stagingReview && (!staging || !options.stagingAccessPassword)) {
    throw new Error("Staging review requires the private staging access gate");
  }
  const stagingReview = options.stagingReview ? createStagingReviewService(db, options.stagingReview) : undefined;
  const session = createWebSession(db, origin, stagingReview?.canOpen);
  const html = (title: string, body: string, page: Page) => shell(title, body, page, staging, Boolean(articleRelease));
  const renderPath = join(webRoot, "src", "renter-pages.mjs");
  const articlePath = join(webRoot, "src", "article-reader.mjs");
  // Both src/web and dist/web resolve the same deployable workspace directory.
  if (!statSync(renderPath).isFile() || !statSync(articlePath).isFile()) throw new Error("Website render assets are unavailable");
  const search = createPublicSearchService(db, evidence, cursorSecret);
  const map = createPublicMapService(db, evidence, mapSource);
  const articles = createPublicArticleService(db, articleRelease);
  const regions = () => db.city.findMany({ orderBy: { code: "asc" }, select: { code: true, name: true, publicationPolicy: true,
    districts: { orderBy: { code: "asc" }, select: { code: true, name: true } } } });

  app.use("/assets", express.static(join(webRoot, "public"), { dotfiles: "deny", index: false, redirect: false, maxAge: "5m" }));
  app.use("/web/auth", session.router);
  app.use("/api/v1", session.cookieBridge);
  if (options.stagingReview && stagingReview) {
    app.use("/api/v1/staging/review", createStagingReviewRouter(db, options.stagingReview, stagingReview));
    app.get("/staging/review", (req, res) => {
      session.setCsrf(req, res);
      res.setHeader("Cache-Control", "private, no-store");
      res.type("html").send(html("預備刊登查核", '<div id="publisher-root"><p role="status">正在載入指定的預備案件。</p><noscript>請啟用 JavaScript 以使用查核工作台。</noscript></div>', "staging-review"));
    });
  }
  app.get("/web/regions", async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json({ data: { regions: await regions() } });
  });
  app.get(["/publisher", "/login"], (req, res) => {
    session.setCsrf(req, res);
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(html("刊登工作台", '<div id="publisher-root"><p role="status">正在載入刊登工作台。</p><noscript>請啟用 JavaScript 以使用刊登工作台。</noscript></div>', "publisher"));
  });
  app.get("/publisher/articles", (req, res) => {
    session.setCsrf(req, res);
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(html("我的文章", '<div id="publisher-root"><p role="status">正在載入文章工作台。</p><noscript>請啟用 JavaScript 以使用文章工作台。</noscript></div>', "article"));
  });

  type Route = "home" | "search" | "detail" | "map";
  const publicDataPhases = { home: "public_search", search: "public_search", detail: "listing_lookup", map: "public_map" } as const;
  const formQuery = (req: Request) => Object.fromEntries(Object.entries(req.query).filter(([name, value]) =>
    value !== "" || !["q", "cityCode", "districtCode", "rentMin", "rentMax", "rentalType", "buildingType"].includes(name),
  ));
  const renter = (route: Route) => async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    const { renderRenterPage } = await import(pathToFileURL(renderPath).href);
    const url = new URL(req.originalUrl, origin);
    const input: Record<string, unknown> = { route, url };
    let phase: RequestFailurePhase = "region_lookup";
    let code = "SITE_DATA_UNAVAILABLE";
    try {
      input.regions = await regions();
      phase = publicDataPhases[route];
      if (route === "home") input.searchData = await search.search({ limit: "6" });
      if (route === "search") input.searchData = await search.search(formQuery(req));
      if (route === "map") {
        if (!mapSource) {
          code = "PUBLIC_MAP_UNAVAILABLE";
          res.status(503);
        }
        else {
          const query = formQuery(req);
          // Search pagination and sort are not supported by a geographic query.
          delete query.sort;
          delete query.cursor;
          delete query.limit;
          input.mapBounds = query.bbox ?? initialMapBounds;
          input.mapData = await map({ ...query, bbox: input.mapBounds });
        }
      }
      if (route === "detail") {
        const id = z.uuid().safeParse(req.params.publicId);
        if (!id.success) throw new DraftError(404, "NOT_FOUND", "目前未提供此房源");
        input.listing = await readPublicListingDetail(db, id.data, evidence);
      }
    } catch (error) {
      const failure = error instanceof DraftError ? { status: error.status, code: error.code, message: error.message }
        : error instanceof ZodError ? { status: 400, code: "VALIDATION_ERROR", message: "搜尋條件格式不正確" }
          : { status: 503, code: "SITE_DATA_UNAVAILABLE", message: "房源資料暫時無法取得，請稍後再試" };
      input.error = failure;
      code = failure.code;
      res.status(failure.status);
    }
    const page = renderRenterPage(input) as { title: string; body: string };
    if (res.statusCode === 503) {
      reportUnavailableRequest(reportRequestFailure, res, { operation: `renter_${route}`, phase, code });
    }
    res.type("html").send(html(page.title, page.body, "renter"));
  };
  app.get(["/articles", "/articles/:publicId"], async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const { renderArticleReader } = await import(pathToFileURL(articlePath).href);
    const detail = req.params.publicId !== undefined;
    const input: Record<string, unknown> = { detail, cursor: typeof req.query.cursor === "string" ? req.query.cursor : undefined };
    try {
      if (detail) {
        const id = z.uuid().safeParse(req.params.publicId);
        if (!id.success) throw new ArticleDraftError(404, "NOT_FOUND", "找不到公開文章");
        input.article = await articles.read(id.data);
      } else input.list = await articles.list(req.query);
    } catch (error) {
      const status = error instanceof ArticleDraftError ? error.status : error instanceof ZodError ? 400 : 503;
      input.error = { status };
      res.status(status);
    }
    const page = renderArticleReader(input) as { title: string; body: string };
    res.type("html").send(html(page.title, page.body, "article-reader"));
  });
  app.get("/", renter("home"));
  app.get("/search", renter("search"));
  app.get("/listings", (_req, res) => { res.redirect(302, "/search"); });
  app.get("/listings/:publicId", renter("detail"));
  app.get("/map", renter("map"));
}
