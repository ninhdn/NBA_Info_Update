"use client";

import { ExternalLink } from "lucide-react";
import Link from "next/link";
import type { GameWithTeams, InjuryReport, InjuryStatus } from "@/lib/types";

interface MatchupInjuryStripProps {
  game: GameWithTeams;
  injuries: InjuryReport[];
}

function statusPillClass(status: InjuryStatus): string {
  if (status === "OUT") {
    return "text-[#EF4444] border-[#EF4444]/40 bg-[#EF4444]/10";
  }
  if (status === "DOUBTFUL" || status === "QUESTIONABLE") {
    return "text-[#F59E0B] border-[#F59E0B]/40 bg-[#F59E0B]/10";
  }
  return "text-[#22C55E] border-[#22C55E]/40 bg-[#22C55E]/10";
}

export function MatchupInjuryStrip({ game, injuries }: MatchupInjuryStripProps) {
  const awayInj = injuries.filter((i) => i.team_id === game.away_team_id);
  const homeInj = injuries.filter((i) => i.team_id === game.home_team_id);

  const renderColumn = (teamId: string, color: string, list: InjuryReport[]) => (
    <div className="bg-[#0D0F13] border border-[#23272F] rounded-sm p-2.5">
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-1.5">
          <span className="w-1.5 h-3.5" style={{ backgroundColor: color }} />
          <span className="font-display font-bold text-xs text-[#F3F5F8]">{teamId}</span>
        </div>
        <span className="text-[10px] font-mono-num text-[#636B78]">
          {list.length} LISTED
        </span>
      </div>

      {list.length === 0 ? (
        <div className="text-[11px] font-mono-num text-[#22C55E]">
          CLEAN REPORT — ALL AVAILABLE
        </div>
      ) : (
        <ul className="space-y-1.5">
          {list.slice(0, 8).map((item) => {
            const tagMatch = /^\[([^\]]+)\]\s*(.*)$/.exec(item.injury_detail);
            const isLongTerm = tagMatch && /LONG-TERM|OUT FOR SEASON/i.test(tagMatch[1]);
            const cleanText = tagMatch ? tagMatch[2] : item.injury_detail;
            const sepIdx = cleanText.indexOf(" — ");
            const diagnosis = sepIdx > 0 ? cleanText.slice(0, sepIdx).trim() : cleanText;
            const note = sepIdx > 0 ? cleanText.slice(sepIdx + 3).trim() : null;
            const hasUrl = Boolean(item.source_url && /^https?:\/\//i.test(item.source_url));
            return (
              <li
                key={item.id}
                className="flex items-start justify-between gap-2 text-xs border-t border-[#23272F]/60 pt-1.5 first:border-t-0 first:pt-0"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-[#F3F5F8] font-medium truncate">
                      {item.player_name}
                    </span>
                    {isLongTerm && (
                      <span className="shrink-0 px-1 py-0.2 text-[9px] font-mono-num uppercase border border-[#3B82F6]/40 bg-[#3B82F6]/10 text-[#3B82F6] rounded-sm">
                        LONG-TERM
                      </span>
                    )}
                    {hasUrl && (
                      <a
                        href={item.source_url!}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Source article for ${item.player_name ?? "player"}`}
                        className="shrink-0 text-[#3B82F6] hover:text-[#F3F5F8]"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                  <div className="text-[11px] text-[#9BA3B0] truncate">
                    {diagnosis}
                  </div>
                  {note && (
                    <div className="text-[10px] text-[#636B78] line-clamp-2 leading-snug mt-0.5">
                      {note}
                    </div>
                  )}
                </div>
                <span
                  className={`shrink-0 px-1.5 py-0.5 text-[10px] font-mono-num font-semibold border rounded-sm ${statusPillClass(
                    item.status,
                  )}`}
                >
                  {item.status}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );

  return (
    <section className="bg-[#111317] border border-[#23272F] rounded-sm p-3">
      <div className="flex items-center justify-between mb-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9BA3B0]">
          MATCHUP INJURY &amp; LATE SCRATCH REPORT
        </span>
        <Link
          href="/injuries"
          className="text-[10px] font-mono-num uppercase text-[#3B82F6] hover:underline"
        >
          FULL LEAGUE PDF INDEX &rarr;
        </Link>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
        {renderColumn(game.away_team_id, game.away_team.primary_color, awayInj)}
        {renderColumn(game.home_team_id, game.home_team.primary_color, homeInj)}
      </div>
    </section>
  );
}
