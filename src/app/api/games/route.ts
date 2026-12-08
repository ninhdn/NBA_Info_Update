import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { isCloudflareRuntime } from "@/lib/cloudflare/env";
import { getRepo } from "@/lib/db";
import { computeScheduleMode, getSchedulerStatusAsync } from "@/lib/orchestrator/scheduler";
import { fetchLiveEdgeScoreboard } from "@/lib/realtime/live-edge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  await ensureBootstrapped();
  const repo = getRepo();
  let games = await repo.getGames(30);

  if (isCloudflareRuntime()) {
    const mode = computeScheduleMode(games, new Date()).mode;
    if (mode === "LIVE_WINDOW" || mode === "PREGAME_WARMUP") {
      const liveSb = await fetchLiveEdgeScoreboard(repo, games).catch(() => null);
      if (liveSb) {
        games = liveSb.games;
      }
    }
  }

  const scheduler = await getSchedulerStatusAsync(games);
  return NextResponse.json({
    games,
    scheduler,
  });
}
