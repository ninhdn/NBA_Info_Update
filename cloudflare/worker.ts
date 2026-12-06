import { ensureBootstrapped } from "../src/lib/bootstrap";
import { type CloudflareBindings, runWithCloudflareEnv } from "../src/lib/cloudflare/env";
import { getRepo } from "../src/lib/db";
import { CURRENT_NBA_SEASON } from "../src/lib/ingest/fantasy";
import { runSchedulerTick } from "../src/lib/orchestrator/scheduler";
import { runWatchdogAudit } from "../src/lib/watchdog";
/* eslint-disable @typescript-eslint/ban-ts-comment */
// @ts-ignore -- generated at build time by `opennextjs-cloudflare build`
import openNextHandler from "../.open-next/worker.js";
/* eslint-enable @typescript-eslint/ban-ts-comment */

async function handleScheduledCron(cron: string): Promise<Record<string, unknown>> {
  if (cron === "* * * * *" || cron === "*/2 * * * *") {
    const tick = await runSchedulerTick();
    return {
      cron,
      mode: tick.evaluation.mode,
      ticks: [{ mode: tick.evaluation.mode, ranWorkers: tick.ranWorkers }],
    };
  }

  if (cron === "*/10 * * * *" || cron === "*/15 * * * *") {
    await ensureBootstrapped();
    const report = await runWatchdogAudit();
    return {
      cron,
      ranAt: report.ranAt,
      actions: report.actions.length,
    };
  }

  if (cron === "0 5 * * *") {
    const tick = await runSchedulerTick({ force: true });
    const seasonRows = await getRepo()
      .getFantasySeasonStats(CURRENT_NBA_SEASON)
      .catch(() => []);
    return {
      cron,
      mode: tick.evaluation.mode,
      ranWorkers: tick.ranWorkers,
      fantasyPlayersUpdated: seasonRows.length,
    };
  }

  // Fallback for any custom cron expression
  const tick = await runSchedulerTick();
  return {
    cron,
    mode: tick.evaluation.mode,
    ranWorkers: tick.ranWorkers,
  };
}

const workerHandler: ExportedHandler<CloudflareBindings> = {
  async fetch(request, env, ctx) {
    return runWithCloudflareEnv(env, () => openNextHandler.fetch(request, env, ctx));
  },

  async scheduled(controller, env, ctx) {
    const startedAt = Date.now();
    console.log(
      JSON.stringify({
        level: "info",
        event: "cron_start",
        cron: controller.cron,
        scheduledTime: controller.scheduledTime,
      }),
    );

    const task = runWithCloudflareEnv(env, async () => {
      try {
        const result = await handleScheduledCron(controller.cron);
        console.log(
          JSON.stringify({
            level: "info",
            event: "cron_complete",
            durationMs: Date.now() - startedAt,
            ...result,
          }),
        );
      } catch (err) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "cron_failed",
            cron: controller.cron,
            durationMs: Date.now() - startedAt,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        throw err;
      }
    });

    ctx.waitUntil(task);
  },
};

export default workerHandler;
