"use client";

import { useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { BoxScoreTable } from "@/components/BoxScoreTable";
import { LeadSparkline } from "@/components/LeadSparkline";
import { MatchupInjuryStrip } from "@/components/MatchupInjuryStrip";
import type { BoxScoreRow, GameWithTeams, InjuryReport, PlayEvent } from "@/lib/types";

interface MatchupCenterProps {
  game: GameWithTeams;
  boxScores: BoxScoreRow[];
  injuries: InjuryReport[];
  plays: PlayEvent[];
  selectedTeamId: string;
  onSelectTeam: (teamId: string) => void;
  onSelectPlayer: (playerId: string) => void;
  scoreFlashTokens: Record<string, number>;
  cellFlashTokens: Record<string, number>;
}

export function MatchupCenter({
  game,
  boxScores,
  injuries,
  plays,
  selectedTeamId,
  onSelectTeam,
  onSelectPlayer,
  scoreFlashTokens,
  cellFlashTokens,
}: MatchupCenterProps) {
  const [playsExpanded, setPlaysExpanded] = useState(false);

  const periodCount = Math.max(4, game.linescore.away.length, game.linescore.home.length);
  const periodLabels = Array.from({ length: periodCount }, (_, idx) =>
    idx < 4 ? `Q${idx + 1}` : `OT${idx - 3}`,
  );

  const awayFlash = scoreFlashTokens[`${game.game_id}:away`] ?? 0;
  const homeFlash = scoreFlashTokens[`${game.game_id}:home`] ?? 0;

  return (
    <div className="space-y-3 min-w-0">
      {/* Matchup Score Banner */}
      <section
        aria-label="Active Matchup Scoreboard"
        className="bg-[#111317] border border-[#23272F] rounded-sm overflow-hidden"
      >
        <div className="grid grid-cols-1 md:grid-cols-12 items-stretch">
          {/* Away Team */}
          <div className="md:col-span-5 p-3 sm:p-4 flex items-center justify-between gap-3 border-b md:border-b-0 md:border-r border-[#23272F]">
            <div className="flex items-center gap-3 min-w-0">
              <div
                className="w-2 h-12 shrink-0"
                style={{ backgroundColor: game.away_team.primary_color }}
              />
              <div className="min-w-0">
                <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                  AWAY &middot; {game.away_team.conference}
                </div>
                <div className="font-display font-extrabold text-lg sm:text-xl text-[#F3F5F8] truncate">
                  {game.away_team.full_name}
                </div>
                <div className="text-[11px] font-mono-num tabular text-[#9BA3B0]">
                  {game.away_team.wins}-{game.away_team.losses} &middot; NET{" "}
                  {game.away_team.net_rtg >= 0 ? "+" : ""}
                  {game.away_team.net_rtg.toFixed(1)}
                </div>
              </div>
            </div>

            <div
              key={`banner-away-${awayFlash}`}
              data-testid="matchup-away-score"
              className={`font-mono-num tabular font-bold text-3xl sm:text-4xl px-2 py-1 rounded-sm ${
                awayFlash > 0 ? "flash-update" : ""
              } ${
                game.status === "FINAL" && game.away_score < game.home_score
                  ? "text-[#9BA3B0]"
                  : "text-[#F3F5F8]"
              }`}
            >
              {game.status === "SCHEDULED" ? "--" : game.away_score}
            </div>
          </div>

          {/* Center Status & Clock */}
          <div className="md:col-span-2 p-2.5 sm:p-3 bg-[#0D0F13] flex flex-row md:flex-col items-center justify-between md:justify-center gap-1.5 border-b md:border-b-0 md:border-r border-[#23272F] text-center">
            <div className="flex items-center gap-1.5">
              <span
                data-testid="matchup-status-badge"
                className={`px-1.5 py-0.5 text-[10px] font-mono-num font-bold uppercase border rounded-sm ${
                  game.status === "LIVE" || game.status === "HALFTIME"
                    ? "border-[#EF4444]/60 text-[#EF4444] bg-[#EF4444]/10"
                    : game.status === "FINAL"
                      ? "border-[#323844] text-[#9BA3B0] bg-[#181B20]"
                      : "border-[#3B82F6]/40 text-[#3B82F6] bg-[#3B82F6]/10"
                }`}
              >
                {game.status}
              </span>
              {game.is_clutch && (
                <span
                  data-testid="matchup-clutch-badge"
                  className="px-1.5 py-0.5 text-[10px] font-mono-num font-bold uppercase border border-[#F59E0B]/50 text-[#F59E0B] bg-[#F59E0B]/15 rounded-sm"
                >
                  CLUTCH
                </span>
              )}
            </div>

            <div
              data-testid="matchup-clock"
              className="font-mono-num tabular text-sm font-bold text-[#F3F5F8]"
            >
              {game.status === "LIVE"
                ? `Q${game.period} ${game.game_clock}`
                : game.status === "HALFTIME"
                  ? "HALFTIME"
                  : game.status === "FINAL"
                    ? "FINAL"
                    : game.game_date}
            </div>

            <div className="text-[10px] font-mono-num text-[#636B78] truncate max-w-[140px]">
              {game.status === "LIVE"
                ? `SHOT ${game.shot_clock}s`
                : game.arena_name ?? "NBA ARENA"}
            </div>
          </div>

          {/* Home Team */}
          <div className="md:col-span-5 p-3 sm:p-4 flex items-center justify-between gap-3">
            <div
              key={`banner-home-${homeFlash}`}
              data-testid="matchup-home-score"
              className={`font-mono-num tabular font-bold text-3xl sm:text-4xl px-2 py-1 rounded-sm order-2 md:order-1 ${
                homeFlash > 0 ? "flash-update" : ""
              } ${
                game.status === "FINAL" && game.home_score < game.away_score
                  ? "text-[#9BA3B0]"
                  : "text-[#F3F5F8]"
              }`}
            >
              {game.status === "SCHEDULED" ? "--" : game.home_score}
            </div>

            <div className="flex items-center gap-3 min-w-0 order-1 md:order-2 md:text-right">
              <div
                className="w-2 h-12 shrink-0 order-first md:order-last"
                style={{ backgroundColor: game.home_team.primary_color }}
              />
              <div className="min-w-0">
                <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                  HOME &middot; {game.home_team.conference}
                </div>
                <div className="font-display font-extrabold text-lg sm:text-xl text-[#F3F5F8] truncate">
                  {game.home_team.full_name}
                </div>
                <div className="text-[11px] font-mono-num tabular text-[#9BA3B0]">
                  {game.home_team.wins}-{game.home_team.losses} &middot; NET{" "}
                  {game.home_team.net_rtg >= 0 ? "+" : ""}
                  {game.home_team.net_rtg.toFixed(1)}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Quarter Linescore Table */}
        <div className="border-t border-[#23272F] bg-[#0D0F13] overflow-x-auto cw-scroll">
          <table className="w-full text-xs font-mono-num tabular border-collapse">
            <thead>
              <tr className="border-b border-[#23272F]/70 text-[10px] text-[#636B78]">
                <th className="px-3 py-1.5 text-left">TEAM</th>
                {periodLabels.map((lbl) => (
                  <th key={lbl} className="px-2.5 py-1.5 text-right">
                    {lbl}
                  </th>
                ))}
                <th className="px-3 py-1.5 text-right text-[#F3F5F8]">T</th>
              </tr>
            </thead>
            <tbody>
              <tr className="border-b border-[#23272F]/50">
                <td className="px-3 py-1.5 font-display font-bold text-[#F3F5F8]">
                  {game.away_team_id}
                </td>
                {periodLabels.map((_, idx) => (
                  <td key={idx} className="px-2.5 py-1.5 text-right text-[#9BA3B0]">
                    {game.linescore.away[idx] ?? "—"}
                  </td>
                ))}
                <td className="px-3 py-1.5 text-right font-bold text-[#F3F5F8]">
                  {game.status === "SCHEDULED" ? "—" : game.away_score}
                </td>
              </tr>
              <tr>
                <td className="px-3 py-1.5 font-display font-bold text-[#F3F5F8]">
                  {game.home_team_id}
                </td>
                {periodLabels.map((_, idx) => (
                  <td key={idx} className="px-2.5 py-1.5 text-right text-[#9BA3B0]">
                    {game.linescore.home[idx] ?? "—"}
                  </td>
                ))}
                <td className="px-3 py-1.5 text-right font-bold text-[#F3F5F8]">
                  {game.status === "SCHEDULED" ? "—" : game.home_score}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* Play-by-Play Live Ticker */}
      {(game.latest_play || plays.length > 0) && (
        <section className="bg-[#111317] border border-[#23272F] rounded-sm">
          <div className="px-3 py-2 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <span className="shrink-0 px-1.5 py-0.5 text-[10px] font-mono-num font-semibold uppercase bg-[#181B20] border border-[#23272F] text-[#3B82F6] rounded-sm">
                PBP
              </span>
              <span
                data-testid="latest-play-text"
                className="text-xs text-[#F3F5F8] truncate font-mono-num"
              >
                {game.latest_play ?? plays[0]?.text}
              </span>
            </div>

            {plays.length > 0 && (
              <button
                type="button"
                onClick={() => setPlaysExpanded((v) => !v)}
                className="shrink-0 inline-flex items-center gap-1 text-[10px] font-mono-num uppercase text-[#9BA3B0] hover:text-[#F3F5F8] cursor-pointer"
              >
                <span>{playsExpanded ? "HIDE LOG" : `LOG (${plays.length})`}</span>
                {playsExpanded ? (
                  <ChevronUp className="w-3.5 h-3.5" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5" />
                )}
              </button>
            )}
          </div>

          {playsExpanded && plays.length > 0 && (
            <div className="border-t border-[#23272F] max-h-48 overflow-y-auto cw-scroll divide-y divide-[#23272F]/60 bg-[#0D0F13]">
              {plays.slice(0, 20).map((pl, idx) => (
                <div
                  key={pl.id || idx}
                  className="px-3 py-1.5 flex items-center justify-between gap-3 text-[11px] font-mono-num"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-[#636B78] shrink-0">
                      Q{pl.period} {pl.clock}
                    </span>
                    <span
                      className={`truncate ${
                        pl.scoringPlay ? "text-[#F3F5F8]" : "text-[#9BA3B0]"
                      }`}
                    >
                      {pl.text}
                    </span>
                  </div>
                  <span className="tabular text-[#9BA3B0] shrink-0">
                    {pl.awayScore}-{pl.homeScore}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Lead Differential Sparkline */}
      <LeadSparkline game={game} />

      {/* 12-Column Box Score */}
      <BoxScoreTable
        game={game}
        boxScores={boxScores}
        selectedTeamId={selectedTeamId}
        onSelectTeam={onSelectTeam}
        onSelectPlayer={onSelectPlayer}
        cellFlashTokens={cellFlashTokens}
      />

      {/* Matchup Injury Strip */}
      <MatchupInjuryStrip game={game} injuries={injuries} />
    </div>
  );
}
