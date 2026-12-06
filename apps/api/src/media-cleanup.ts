import "dotenv/config";
import {
  createMediaCleanupWorker,
  readMediaCleanupWorkerConfig,
} from "./modules/media/media-cleanup-worker.js";

async function run() {
  const config = readMediaCleanupWorkerConfig();
  if (!config) {
    console.info(JSON.stringify({ event: "media_cleanup_worker_disabled" }));
    return;
  }

  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  let disconnect: (() => Promise<void>) | undefined;
  try {
    const { configuredMedia } = await import("./modules/media/media-runtime.js");
    const media = configuredMedia({ cleanupOnly: true });
    if (!media) throw new Error("Image storage is unavailable");
    const { prisma } = await import("./lib/prisma.js");
    disconnect = () => prisma.$disconnect();
    const { createDraftMediaService } = await import("./modules/media/draft-media.service.js");
    const service = createDraftMediaService(prisma, media);
    if (controller.signal.aborted) return;
    const worker = createMediaCleanupWorker(config, service.recoverCleanupPage, {
      report: event => console.info(JSON.stringify(event)),
    });
    console.info(JSON.stringify({ event: "media_cleanup_worker_started", batchSize: config.batchSize }));
    await worker.run(controller.signal);
    console.info(JSON.stringify({ event: "media_cleanup_worker_stopped" }));
  } finally {
    try { await disconnect?.(); }
    finally {
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
    }
  }
}

run().catch(() => {
  // Environment values, provider errors and asset identifiers are private.
  console.error(JSON.stringify({ event: "media_cleanup_worker_failed" }));
  process.exitCode = 1;
});
