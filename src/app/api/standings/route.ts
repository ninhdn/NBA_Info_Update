import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  await ensureBootstrapped();
  const repo = getRepo();
  const standings = await repo.getStandings();
  return NextResponse.json(standings);
}
