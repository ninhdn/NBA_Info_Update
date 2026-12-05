"use client";

import type { GameWithTeams } from "@/lib/types";

interface ScoreboardTickerProps {
  games: GameWithTeams[];
  selectedGameId: string;
  onSelectGame: (gameId: string) => void;
  scoreFlashTokens: Record<string, number>;
}

function formatTipoffEt(isoUtc: string): string {
  try {
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    })
      .format(new Date(isoUtc))
      .replace(/\s+/g, " ")
      .trim();
    return `${formatted} ET`;
  } catch {
    return "SCHED";
  }
}

export function ScoreboardTicker({
  games,
  selectedGameId,
  onSelectGame,
  scoreFlashTokens,
}: ScoreboardTickerProps) {
  return (
    <section
      aria-label="NBA Scoreboard Ticker"
      className="w-full bg-[#111317] border-b border-[#23272F] px-3 py-2"
    >
      <div className="flex items-stretch gap-2 overflow-x-auto cw-scroll pb-0.5">
        {games.map((g) => {
          const isSelected = g.game_id === selectedGameId;
          const isLive = g.status === "LIVE" || g.status === "HALFTIME";
          const awayWin = g.status === "FINAL" && g.away_score > g.home_score;
          const homeWin = g.status === "FINAL" && g.home_score > g.away_score;
          const awayFlash = scoreFlashTokens[`${g.game_id}:away`] ?? 0;
          const homeFlash = scoreFlashTokens[`${g.game_id}:home`] ?? 0;

          return (
            <button
              key={g.game_id}
              type="button"
              onClick={() => onSelectGame(g.game_id)}
              data-testid={`ticker-game-${g.game_id}`}
              className={`shrink-0 w-[178px] text-left px-2.5 py-2 border rounded-sm transition-colors cursor-pointer ${
                isSelected
                  ? "bg-[#181B20] border-[#3B82F6]"
                  : "bg-[#0D0F13] border-[#23272F] hover:border-[#323844]"
              }`}
            >
              <div className="flex items-center justify-between gap-1 mb-1.5">
                <span
                  className={`text-[10px] font-mono-num uppercase tracking-wide ${
                    isLive
                      ? "text-[#EF4444] font-semibold"
                      : g.status === "FINAL"
                        ? "text-[#9BA3B0]"
                        : "text-[#636B78]"
                  }`}
                >
                  {g.status === "LIVE"
                    ? `Q${g.period} ${g.game_clock}`
                    : g.status === "HALFTIME"
                      ? "HALF"
                      : g.status === "FINAL"
                        ? "FINAL"
                        : formatTipoffEt(g.start_time_utc)}
                </span>

                {g.is_clutch ? (
                  <span
                    data-testid={`clutch-badge-${g.game_id}`}
                    className="px-1 py-0.5 text-[9px] font-bold tracking-wider uppercase bg-[#F59E0B]/15 text-[#F59E0B] border border-[#F59E0B]/40 rounded-sm"
                  >
                    CLUTCH
                  </span>
                ) : (
                  <span className="text-[9px] font-mono-num text-[#636B78] uppercase">
                    {g.game_date.slice(5)}
                  </span>
                )}
              </div>

              {/* Away row */}
              <div className="flex items-center justify-between text-xs leading-tight mb-1">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    className="w-1 h-3.5 shrink-0"
                    style={{ backgroundColor: g.away_team.primary_color }}
                  />
                  <span
                    className={`font-display font-bold tracking-wide ${
                      awayWin || isLive ? "text-[#F3F5F8]" : "text-[#9BA3B0]"
                    }`}
                  >
                    {g.away_team_id}
                  </span>
                  <span className="text-[10px] font-mono-num text-[#636B78]">
                    {g.away_team.wins}-{g.away_team.losses}
                  </span>
                </div>
                <span
                  key={`a-${awayFlash}`}
                  className={`font-mono-num tabular font-semibold px-1 rounded-sm ${
                    awayFlash > 0 ? "flash-update" : ""
                  } ${awayWin ? "text-[#F3F5F8]" : "text-[#9BA3B0]"}`}
                >
                  {g.status === "SCHEDULED" ? "-" : g.away_score}
                </span>
              </div>

              {/* Home row */}
              <div className="flex items-center justify-between text-xs leading-tight">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    className="w-1 h-3.5 shrink-0"
                    style={{ backgroundColor: g.home_team.primary_color }}
                  />
                  <span
                    className={`font-display font-bold tracking-wide ${
                      homeWin || isLive ? "text-[#F3F5F8]" : "text-[#9BA3B0]"
                    }`}
                  >
                    {g.home_team_id}
                  </span>
                  <span className="text-[10px] font-mono-num text-[#636B78]">
                    {g.home_team.wins}-{g.home_team.losses}
                  </span>
                </div>
                <span
                  key={`h-${homeFlash}`}
                  className={`font-mono-num tabular font-semibold px-1 rounded-sm ${
                    homeFlash > 0 ? "flash-update" : ""
                  } ${homeWin ? "text-[#F3F5F8]" : "text-[#9BA3B0]"}`}
                >
                  {g.status === "SCHEDULED" ? "-" : g.home_score}
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
