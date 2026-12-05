import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { runWatchdogAudit } from "@/lib/watchdog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = request.headers.get("authorization");
    if (auth !== `Bearer ${secret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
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
