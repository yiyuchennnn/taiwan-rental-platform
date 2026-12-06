import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";

export const stagingAccessUsername = "xinan-staging";
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest();

export function requireStagingAccess(password: string): RequestHandler {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(password)) throw new Error("Invalid WEB_STAGING_ACCESS_PASSWORD");
  const expectedBasic = digest(`${stagingAccessUsername}:${password}`);
  const expectedHeader = digest(password);

  return (req, res, next) => {
    if (req.path === "/api/v1/health" && (req.method === "GET" || req.method === "HEAD")) return next();
    res.setHeader("Cache-Control", "private, no-store");
    res.vary("Authorization");
    res.vary("X-Staging-Access");

    const basic = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(req.get("Authorization") ?? "")?.[1];
    const header = req.get("X-Staging-Access");
    const browserAllowed = basic !== undefined && timingSafeEqual(digest(Buffer.from(basic, "base64")), expectedBasic);
    const automationAllowed = header !== undefined && timingSafeEqual(digest(header), expectedHeader);
    if (!browserAllowed && !automationAllowed) {
      res.setHeader("WWW-Authenticate", 'Basic realm="Xinan staging", charset="UTF-8"');
      res.status(401).json({ error: { code: "STAGING_ACCESS_REQUIRED", message: "請輸入信安預備站的存取憑證" } });
      return;
    }

    // Browser Basic credentials are consumed here so the site's session cookie
    // can authenticate the request. Automated Bearer callers keep their token.
    if (basic !== undefined) delete req.headers.authorization;
    delete req.headers["x-staging-access"];
    return next();
  };
}
