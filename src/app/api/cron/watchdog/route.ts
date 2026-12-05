import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getEnvVar, verifyBearerSecret } from "@/lib/cloudflare/env";
import { runWatchdogAudit } from "@/lib/watchdog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const secret = getEnvVar("CRON_SECRET");
  if (!(await verifyBearerSecret(request, secret))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  await ensureBootstrapped();
  const report = await runWatchdogAudit();
  return NextResponse.json({
    ok: true,
    ...report,
  });
}

export async function POST(request: Request) {
  return GET(request);
}
