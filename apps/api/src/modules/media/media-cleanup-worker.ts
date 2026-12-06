import { setTimeout as sleep } from "node:timers/promises";

export interface MediaCleanupPageRequest {
  afterId: string | null;
  limit: number;
  signal: AbortSignal;
}

export interface MediaCleanupPageResult {
  examined: number;
  cleaned: number;
  nextCursor: string | null;
}

export interface MediaCleanupWorkerConfig {
  batchSize: number;
  pollIntervalMs: number;
  maxRetryIntervalMs: number;
}

type CleanupEvent =
  | { event: "media_cleanup_page"; examined: number; cleaned: number; unfinished: number }
  | { event: "media_cleanup_scan_retry"; delayMs: number };

interface WorkerHooks {
  wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  report?: (event: CleanupEvent) => void;
}

export function readMediaCleanupWorkerConfig(values: Record<string, string | undefined> = process.env): MediaCleanupWorkerConfig | undefined {
  const enabled = values.IMAGE_CLEANUP_WORKER_ENABLED;
  if (enabled === undefined || enabled === "0") return undefined;
  if (enabled !== "1") throw new Error("Invalid IMAGE_CLEANUP_WORKER_ENABLED");

  const integer = (name: string, fallback: number, minimum: number, maximum: number) => {
    const value = values[name];
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
      throw new Error(`Invalid ${name}`);
    }
    return parsed;
  };
  const pollIntervalMs = integer("IMAGE_CLEANUP_POLL_INTERVAL_MS", 30_000, 1_000, 300_000);
  return {
    batchSize: integer("IMAGE_CLEANUP_BATCH_SIZE", 20, 1, 100),
    pollIntervalMs,
    maxRetryIntervalMs: integer("IMAGE_CLEANUP_MAX_RETRY_INTERVAL_MS", 300_000, pollIntervalMs, 3_600_000),
  };
}

/** Runs bounded pages of jobs already approved for cleanup. Job ownership and
 * remote proof are the service's responsibility, including across processes. */
export function createMediaCleanupWorker(
  config: MediaCleanupWorkerConfig,
  recoverPage: (request: MediaCleanupPageRequest) => Promise<MediaCleanupPageResult>,
  hooks: WorkerHooks = {},
) {
  const { batchSize, pollIntervalMs, maxRetryIntervalMs } = config;
  const wait = hooks.wait ?? ((delayMs, signal) => sleep(delayMs, undefined, { signal }));
  const increase = (delayMs: number) => Math.min(delayMs * 2, maxRetryIntervalMs);
  let running = false;

  return {
    async run(signal: AbortSignal) {
      if (running) throw new Error("Media cleanup worker is already running");
      running = true;
      let cursor: string | null = null;
      let scanRetryMs = pollIntervalMs;
      let sweepRetryMs = pollIntervalMs;
      let unfinishedInSweep = false;

      try {
        while (!signal.aborted) {
          let page: MediaCleanupPageResult;
          let delayMs: number;
          try {
            page = await recoverPage({ afterId: cursor, limit: batchSize, signal });
          } catch {
            if (signal.aborted) break;
            delayMs = scanRetryMs;
            scanRetryMs = increase(scanRetryMs);
            hooks.report?.({ event: "media_cleanup_scan_retry", delayMs });
            await wait(delayMs, signal);
            continue;
          }
          if (signal.aborted) break;

          if (page.nextCursor !== null && page.nextCursor === cursor) {
            throw new Error("Media cleanup cursor did not advance");
          }
          scanRetryMs = pollIntervalMs;
          cursor = page.nextCursor;
          const unfinished = page.examined - page.cleaned;
          unfinishedInSweep ||= unfinished > 0;
          if (page.examined > 0) {
            hooks.report?.({ event: "media_cleanup_page", examined: page.examined, cleaned: page.cleaned, unfinished });
          }

          // Advance past failed jobs for this sweep. Revisit them on a later
          // sweep without starving larger IDs or tight-looping against R2.
          if (cursor !== null) {
            delayMs = Math.min(1_000, pollIntervalMs);
          } else {
            delayMs = unfinishedInSweep ? sweepRetryMs : pollIntervalMs;
            sweepRetryMs = unfinishedInSweep ? increase(sweepRetryMs) : pollIntervalMs;
            unfinishedInSweep = false;
          }
          await wait(delayMs, signal);
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      } finally {
        running = false;
      }
    },
  };
}
