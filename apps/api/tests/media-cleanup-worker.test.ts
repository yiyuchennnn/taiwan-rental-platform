import { describe, expect, test, vi } from "vitest";
import {
  createMediaCleanupWorker,
  readMediaCleanupWorkerConfig,
  type MediaCleanupPageRequest,
  type MediaCleanupPageResult,
} from "../src/modules/media/media-cleanup-worker.js";

const config = { batchSize: 2, pollIntervalMs: 4_000, maxRetryIntervalMs: 10_000 };

describe("image cleanup worker config", () => {
  test("requires its own explicit opt-in and does not use the upload enable switch", () => {
    expect(readMediaCleanupWorkerConfig({ IMAGE_UPLOADS_ENABLED: "1" })).toBeUndefined();
    expect(readMediaCleanupWorkerConfig({
      IMAGE_CLEANUP_WORKER_ENABLED: "0",
      IMAGE_CLEANUP_BATCH_SIZE: "invalid",
    })).toBeUndefined();
    expect(readMediaCleanupWorkerConfig({
      IMAGE_CLEANUP_WORKER_ENABLED: "1",
      IMAGE_UPLOADS_ENABLED: "0",
    })).toEqual({ batchSize: 20, pollIntervalMs: 30_000, maxRetryIntervalMs: 300_000 });
  });

  test.each([
    { IMAGE_CLEANUP_WORKER_ENABLED: "true" },
    { IMAGE_CLEANUP_BATCH_SIZE: "101" },
    { IMAGE_CLEANUP_BATCH_SIZE: "2.0" },
    { IMAGE_CLEANUP_POLL_INTERVAL_MS: "999" },
    { IMAGE_CLEANUP_MAX_RETRY_INTERVAL_MS: "1000" },
  ])("rejects an invalid worker config: %j", invalid => {
    expect(() => readMediaCleanupWorkerConfig({
      IMAGE_CLEANUP_WORKER_ENABLED: "1",
      ...invalid,
    })).toThrow(/Invalid IMAGE_CLEANUP_/);
  });
});

test("advances past unsuccessful jobs and retries them only after a sweep", async () => {
  const controller = new AbortController();
  const recoverPage = vi.fn<(request: MediaCleanupPageRequest) => Promise<MediaCleanupPageResult>>()
    .mockResolvedValueOnce({ examined: 2, cleaned: 0, nextCursor: "b" })
    .mockResolvedValueOnce({ examined: 1, cleaned: 1, nextCursor: null })
    .mockResolvedValueOnce({ examined: 2, cleaned: 0, nextCursor: "b" })
    .mockResolvedValueOnce({ examined: 0, cleaned: 0, nextCursor: null })
    .mockResolvedValueOnce({ examined: 2, cleaned: 2, nextCursor: null });
  const delays: number[] = [];
  const report = vi.fn();
  const worker = createMediaCleanupWorker(config, recoverPage, {
    async wait(delayMs) {
      delays.push(delayMs);
      if (delays.length === 5) controller.abort();
    },
    report,
  });

  await worker.run(controller.signal);
  expect(recoverPage.mock.calls.map(([request]) => [request.afterId, request.limit])).toEqual([
    [null, 2], ["b", 2], [null, 2], ["b", 2], [null, 2],
  ]);
  expect(delays).toEqual([1_000, 4_000, 1_000, 8_000, 4_000]);
  expect(report.mock.calls.map(([event]) => event)).toEqual([
    { event: "media_cleanup_page", examined: 2, cleaned: 0, unfinished: 2 },
    { event: "media_cleanup_page", examined: 1, cleaned: 1, unfinished: 0 },
    { event: "media_cleanup_page", examined: 2, cleaned: 0, unfinished: 2 },
    { event: "media_cleanup_page", examined: 2, cleaned: 2, unfinished: 0 },
  ]);
});

test("backs off a scan failure, keeping its cursor and excluding exception details", async () => {
  const controller = new AbortController();
  const recoverPage = vi.fn<(request: MediaCleanupPageRequest) => Promise<MediaCleanupPageResult>>()
    .mockResolvedValueOnce({ examined: 2, cleaned: 2, nextCursor: "b" })
    .mockRejectedValueOnce(new Error("private connection context"))
    .mockRejectedValueOnce(new Error("private connection context"))
    .mockRejectedValueOnce(new Error("private connection context"))
    .mockRejectedValueOnce(new Error("private connection context"))
    .mockResolvedValueOnce({ examined: 0, cleaned: 0, nextCursor: null })
    .mockRejectedValueOnce(new Error("private connection context"));
  const delays: number[] = [];
  const report = vi.fn();
  const worker = createMediaCleanupWorker(config, recoverPage, {
    async wait(delayMs) {
      delays.push(delayMs);
      if (delays.length === 7) controller.abort();
    },
    report,
  });

  await worker.run(controller.signal);
  expect(recoverPage.mock.calls.map(([request]) => request.afterId)).toEqual([
    null, "b", "b", "b", "b", "b", null,
  ]);
  expect(delays).toEqual([1_000, 4_000, 8_000, 10_000, 10_000, 4_000, 4_000]);
  expect(report.mock.calls.slice(1).map(([event]) => event)).toEqual(
    [4_000, 8_000, 10_000, 10_000, 4_000].map(delayMs => ({ event: "media_cleanup_scan_retry", delayMs })),
  );
});

test("refuses overlapping runs and drains an in-flight page on shutdown", async () => {
  const controller = new AbortController();
  let finishPage!: (page: MediaCleanupPageResult) => void;
  const recoverPage = vi.fn((_request: MediaCleanupPageRequest) => new Promise<MediaCleanupPageResult>(resolve => {
    finishPage = resolve;
  }));
  const wait = vi.fn(async () => {});
  const worker = createMediaCleanupWorker(config, recoverPage, { wait });
  const run = worker.run(controller.signal);
  await expect(worker.run(controller.signal)).rejects.toThrow("already running");
  expect(recoverPage).toHaveBeenCalledExactlyOnceWith({
    afterId: null,
    limit: 2,
    signal: controller.signal,
  });

  controller.abort();
  finishPage({ examined: 1, cleaned: 1, nextCursor: null });
  await expect(run).resolves.toBeUndefined();
  expect(wait).not.toHaveBeenCalled();
  await expect(worker.run(controller.signal)).resolves.toBeUndefined();
  expect(recoverPage).toHaveBeenCalledOnce();
});

test("an abort during the poll wait stops without requesting another page", async () => {
  const controller = new AbortController();
  const recoverPage = vi.fn(async () => ({ examined: 0, cleaned: 0, nextCursor: null }));
  const worker = createMediaCleanupWorker(config, recoverPage, {
    async wait(_delayMs, signal) {
      expect(signal).toBe(controller.signal);
      controller.abort();
      throw signal.reason;
    },
  });

  await expect(worker.run(controller.signal)).resolves.toBeUndefined();
  expect(recoverPage).toHaveBeenCalledOnce();
});
