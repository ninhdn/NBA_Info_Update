import { NextRequest, NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { buildFantasyRoundPayload, buildFantasySeasonPayload } from "@/lib/ingest/fantasy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  await ensureBootstrapped();
  const url = new URL(req.url);
  const scope = url.searchParams.get("scope") === "season" ? "season" : "round";
  const forceRefresh = url.searchParams.get("refresh") === "1";

  if (scope === "season") {
    const seasonPayload = await buildFantasySeasonPayload({ forceRefresh });
    return NextResponse.json(seasonPayload);
  }

  const rawOffset = Number.parseInt(url.searchParams.get("roundOffset") ?? "0", 10);
  const roundOffset = Number.isFinite(rawOffset) ? Math.max(-1, Math.min(1, rawOffset)) : 0;
  const dayFilter = url.searchParams.get("day")?.trim() || null;

  const payload = await buildFantasyRoundPayload(roundOffset, {
    forceRefresh,
    dayFilter,
  });

  return NextResponse.json(payload);
}
