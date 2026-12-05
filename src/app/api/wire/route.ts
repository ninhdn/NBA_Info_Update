import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import type { WireCategory } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  await ensureBootstrapped();
  const url = new URL(request.url);
  const category = (url.searchParams.get("category") || "ALL") as WireCategory | "ALL";
  const query = url.searchParams.get("q") || "";
  const limit = Math.min(100, Number(url.searchParams.get("limit") || 50));

  const repo = getRepo();
  const items = await repo.getWireItems({ category, query, limit });
  return NextResponse.json({ items });
}
