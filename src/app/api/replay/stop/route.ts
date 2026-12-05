import { NextResponse } from "next/server";
import { stopReplay } from "@/lib/realtime/replay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  const result = await stopReplay(true);
  return NextResponse.json(result);
}
