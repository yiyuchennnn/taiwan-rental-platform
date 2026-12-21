import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import request from "supertest";
import { expect, test, vi } from "vitest";
import { createApp } from "../src/app-factory.js";
import type { RequestFailureReporter } from "../src/lib/request-diagnostics.js";
import { DraftError } from "../src/modules/listings/draft.service.js";

const origin = "https://staging.example.test";
const privateText = "private database error from user@example.test";
const clientRequestId = "private-client-supplied-id";

function appWithDatabase(database: object, reportRequestFailure: RequestFailureReporter) {
  return request(createApp(database as PrismaClient, undefined, undefined, {
    web: { origin }, reportRequestFailure,
  }));
}

test("readiness reports only the application code and server request ID", async () => {
  const report = vi.fn<RequestFailureReporter>();
  const http = appWithDatabase({ user: { findFirst: async () => { throw new Error(privateText); } } }, report);
  const response = await http.get("/api/v1/readiness")
    .set("X-Request-Id", clientRequestId)
    .expect(503)
    .expect("Cache-Control", "no-store");
  expect(response.body).toEqual({ error: { code: "DEPENDENCIES_UNAVAILABLE", message: "必要資料庫或資料結構尚未就緒" } });
  const requestId = response.headers["x-request-id"];
  expect(requestId).toMatch(/^[0-9a-f-]{36}$/i);
  expect(requestId).not.toBe(clientRequestId);
  expect(report.mock.calls).toEqual([[{
    event: "request_unavailable", status: 503, requestId,
    operation: "readiness", phase: "database_schema", code: "DEPENDENCIES_UNAVAILABLE",
  }]]);
});

test("renter failures distinguish region lookup from the guarded search", async () => {
  const report = vi.fn<RequestFailureReporter>();
  const city = { findMany: vi.fn().mockRejectedValueOnce(new Error(privateText)).mockResolvedValue([]) };
  const transaction = vi.fn().mockRejectedValue(new DraftError(503, "PUBLICATION_EVIDENCE_UNAVAILABLE", privateText));
  const http = appWithDatabase({ city, $transaction: transaction }, report);
  const catalogue = await http.get("/").expect(503).expect("Cache-Control", "no-store").expect("Content-Type", /text\/html/);
  expect(transaction).not.toHaveBeenCalled();
  const search = await http.get("/search").query({ q: "private input" }).expect(503);
  expect(search.text).toContain('data-testid="search-error"');
  expect(report.mock.calls).toEqual([
    [{ event: "request_unavailable", status: 503, requestId: catalogue.headers["x-request-id"],
      operation: "renter_home", phase: "region_lookup", code: "SITE_DATA_UNAVAILABLE" }],
    [{ event: "request_unavailable", status: 503, requestId: search.headers["x-request-id"],
      operation: "renter_search", phase: "public_search", code: "PUBLICATION_EVIDENCE_UNAVAILABLE" }],
  ]);
});

test("listing and map diagnostics redact an unrecognized code and exclude the listing ID", async () => {
  const report = vi.fn<RequestFailureReporter>();
  const publicId = randomUUID();
  const transaction = vi.fn().mockRejectedValue(new DraftError(503, privateText, privateText));
  const http = appWithDatabase({ city: { findMany: async () => [] }, $transaction: transaction }, report);
  await http.get("/listings/invalid").expect(404);
  expect(report).not.toHaveBeenCalled();
  const listing = await http.get(`/listings/${publicId}`).expect(503);
  const map = await http.get("/map").expect(503);
  expect(report.mock.calls).toEqual([
    [{ event: "request_unavailable", status: 503, requestId: listing.headers["x-request-id"],
      operation: "renter_detail", phase: "listing_lookup", code: "SITE_DATA_UNAVAILABLE" }],
    [{ event: "request_unavailable", status: 503, requestId: map.headers["x-request-id"],
      operation: "renter_map", phase: "public_map", code: "PUBLIC_MAP_UNAVAILABLE" }],
  ]);
});

test.each(["throws", "rejects"] as const)("a reporter that %s preserves the original responses", async behavior => {
  const report = vi.fn<RequestFailureReporter>(() => {
    if (behavior === "throws") throw new Error(privateText);
    return Promise.reject(new Error(privateText));
  });
  const http = appWithDatabase({
    user: { findFirst: async () => { throw new Error(privateText); } },
    city: { findMany: async () => { throw new Error(privateText); } },
  }, report);
  await http.get("/api/v1/readiness").expect(503).expect("Cache-Control", "no-store");
  await http.get("/").expect(503).expect("Content-Type", /text\/html/);
  expect(report).toHaveBeenCalledTimes(2);
});
