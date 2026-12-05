import { NextResponse } from "next/server";
import { getEnvVar, verifyBearerSecret } from "@/lib/cloudflare/env";
import { runSchedulerTick } from "@/lib/orchestrator/scheduler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const secret = getEnvVar("CRON_SECRET");
  if (!(await verifyBearerSecret(request, secret))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const force = url.searchParams.get("force") === "1";
  const forceContracts = url.searchParams.get("forceContracts") === "1";
  const forceAverages = url.searchParams.get("forceAverages") === "1";
  const result = await runSchedulerTick({ force, forceContracts, forceAverages });
  return NextResponse.json({
    ok: true,
    ...result,
    timestamp: new Date().toISOString(),
  });
}

export async function POST(request: Request) {
  return GET(request);
}
