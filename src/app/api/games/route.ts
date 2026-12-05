import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { getSchedulerStatus } from "@/lib/orchestrator/scheduler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  await ensureBootstrapped();
  const repo = getRepo();
  const games = await repo.getGames(30);
  return NextResponse.json({
    games,
    scheduler: getSchedulerStatus(),
  });
}
