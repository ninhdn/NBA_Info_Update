import { NextResponse } from "next/server";
import { ensureBootstrapped } from "@/lib/bootstrap";
import { getRepo } from "@/lib/db";
import { getLatestInjuryPdfUrl } from "@/lib/ingest/injuries-pdf";
import type { InjuryStatus } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  await ensureBootstrapped();
  const url = new URL(request.url);
  const teamId = url.searchParams.get("team") || "ALL";
  const status = (url.searchParams.get("status") || "ALL") as InjuryStatus | "ALL";
  const source = url.searchParams.get("source") || "ALL";
  const query = url.searchParams.get("q") || "";

  const repo = getRepo();
  const injuries = await repo.getInjuries({ teamId, status, source, query, limit: 500 });

  return NextResponse.json({
    injuries,
    pdfUrl: getLatestInjuryPdfUrl(),
    total: injuries.length,
  });
}
