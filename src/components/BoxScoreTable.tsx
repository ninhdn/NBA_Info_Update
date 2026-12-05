"use client";

import { useRef } from "react";
import type { BoxScoreRow, GameWithTeams } from "@/lib/types";

interface BoxScoreTableProps {
  game: GameWithTeams;
  boxScores: BoxScoreRow[];
  selectedTeamId: string;
  onSelectTeam: (teamId: string) => void;
  onSelectPlayer: (playerId: string) => void;
  cellFlashTokens: Record<string, number>;
}

const STAT_COLUMNS = [
  "MIN",
  "PTS",
  "REB",
  "AST",
  "STL",
  "BLK",
  "TOV",
  "FG",
  "3PT",
  "FT",
  "+/-",
  "TS%",
] as const;

export function BoxScoreTable({
  game,
  boxScores,
  selectedTeamId,
  onSelectTeam,
  onSelectPlayer,
  cellFlashTokens,
}: BoxScoreTableProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const teamRows = boxScores.filter((r) => r.team_id === selectedTeamId);
  const starters = teamRows.filter((r) => r.is_starter && r.dnp_reason === null);
  const bench = teamRows.filter((r) => !r.is_starter && r.dnp_reason === null);
  const dnp = teamRows.filter((r) => r.dnp_reason !== null);

  const renderStatCell = (
    playerId: string,
    statKey: string,
    value: string | number,
    highlight = false,
  ) => {
    const token = cellFlashTokens[`${playerId}:${statKey}`] ?? 0;
    return (
      <td
        key={`${statKey}-${token}`}
        className={`px-2.5 py-1.5 text-right font-mono-num tabular text-xs whitespace-nowrap ${
          token > 0 ? "flash-update" : ""
        } ${highlight ? "font-bold text-[#F3F5F8]" : "text-[#9BA3B0]"}`}
      >
        {value}
      </td>
    );
  };

  const renderPlayerRow = (row: BoxScoreRow) => {
    const plusMinusStr =
      row.plus_minus > 0 ? `+${row.plus_minus}` : String(row.plus_minus);

    return (
      <tr
        key={row.player_id}
        data-testid={`boxscore-row-${row.player_id}`}
        onClick={() => onSelectPlayer(row.player_id)}
        className="border-b border-[#23272F]/70 hover:bg-[#181B20] transition-colors cursor-pointer group"
      >
        <td className="sticky left-0 z-10 bg-[#111317] group-hover:bg-[#181B20] px-3 py-1.5 border-r border-[#23272F] min-w-[164px] max-w-[200px]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              {row.on_court && (
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full bg-[#22C55E] shrink-0"
                  title="Currently on court"
                />
              )}
              <span className="text-xs font-medium text-[#F3F5F8] truncate group-hover:text-[#3B82F6]">
                {row.player_name}
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0 text-[10px] font-mono-num text-[#636B78]">
              {row.jersey_number && <span>#{row.jersey_number}</span>}
              {row.position && <span>{row.position}</span>}
            </div>
          </div>
        </td>

        {row.dnp_reason ? (
          <td
            colSpan={12}
            className="px-3 py-1.5 text-[11px] font-mono-num uppercase text-[#636B78] tracking-wide"
          >
            DNP — {row.dnp_reason}
          </td>
        ) : (
          <>
            {renderStatCell(row.player_id, "minutes", row.minutes)}
            {renderStatCell(row.player_id, "pts", row.pts, true)}
            {renderStatCell(row.player_id, "reb", row.reb)}
            {renderStatCell(row.player_id, "ast", row.ast)}
            {renderStatCell(row.player_id, "stl", row.stl)}
            {renderStatCell(row.player_id, "blk", row.blk)}
            {renderStatCell(row.player_id, "tov", row.tov)}
            {renderStatCell(row.player_id, "fg", `${row.fgm}-${row.fga}`)}
            {renderStatCell(row.player_id, "fg3", `${row.fg3m}-${row.fg3a}`)}
            {renderStatCell(row.player_id, "ft", `${row.ftm}-${row.fta}`)}
            <td
              key={`pm-${cellFlashTokens[`${row.player_id}:plus_minus`] ?? 0}`}
              className={`px-2.5 py-1.5 text-right font-mono-num tabular text-xs whitespace-nowrap ${
                (cellFlashTokens[`${row.player_id}:plus_minus`] ?? 0) > 0 ? "flash-update" : ""
              } ${
                row.plus_minus > 0
                  ? "text-[#22C55E]"
                  : row.plus_minus < 0
                    ? "text-[#EF4444]"
                    : "text-[#9BA3B0]"
              }`}
            >
              {plusMinusStr}
            </td>
            {renderStatCell(row.player_id, "ts_pct", `${row.ts_pct.toFixed(1)}%`)}
          </>
        )}
      </tr>
    );
  };

  return (
    <div className="bg-[#111317] border border-[#23272F] rounded-sm overflow-hidden">
      {/* Header + Team Switcher */}
      <div className="px-3 py-2 border-b border-[#23272F] flex flex-wrap items-center justify-between gap-2 bg-[#14171C]">
        <div className="flex items-center gap-1.5">
          {[game.away_team, game.home_team].map((team) => {
            const active = selectedTeamId === team.id;
            return (
              <button
                key={team.id}
                type="button"
                onClick={() => onSelectTeam(team.id)}
                data-testid={`boxscore-tab-${team.id}`}
                className={`px-2.5 py-1 text-xs font-display font-bold uppercase tracking-wider border rounded-sm flex items-center gap-1.5 cursor-pointer transition-colors ${
                  active
                    ? "bg-[#181B20] border-[#3B82F6] text-[#F3F5F8]"
                    : "bg-[#0D0F13] border-[#23272F] text-[#9BA3B0] hover:text-[#F3F5F8]"
                }`}
              >
                <span
                  className="w-1.5 h-3"
                  style={{ backgroundColor: team.primary_color }}
                />
                <span>{team.id}</span>
                <span className="font-mono-num text-[10px] text-[#636B78]">
                  {team.id === game.away_team_id ? "AWAY" : "HOME"}
                </span>
              </button>
            );
          })}
        </div>

        <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
          CLICK ANY PLAYER ROW FOR SALARY &amp; SEASON TELEMETRY
        </div>
      </div>

      {teamRows.length === 0 ? (
        <div className="p-6 text-center text-xs text-[#636B78] font-mono-num">
          {game.status === "SCHEDULED"
            ? "BOX SCORE WILL POPULATE AT TIPOFF"
            : "LOADING TEAM BOX SCORE..."}
        </div>
      ) : (
        <div
          ref={scrollContainerRef}
          data-testid="boxscore-scroll-container"
          className="w-full overflow-x-auto cw-scroll"
        >
          <table className="w-full border-collapse text-left min-w-[780px]">
            <thead>
              <tr className="border-b border-[#23272F] bg-[#0D0F13] text-[10px] font-mono-num uppercase tracking-wider text-[#636B78]">
                <th className="sticky left-0 z-20 bg-[#0D0F13] px-3 py-2 border-r border-[#23272F] min-w-[164px]">
                  PLAYER
                </th>
                {STAT_COLUMNS.map((col) => (
                  <th key={col} className="px-2.5 py-2 text-right whitespace-nowrap">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {starters.length > 0 && (
                <>
                  <tr className="bg-[#0D0F13]/60 border-b border-[#23272F]">
                    <td
                      colSpan={13}
                      className="px-3 py-1 text-[10px] font-mono-num uppercase tracking-wider text-[#636B78]"
                    >
                      STARTERS ({starters.length})
                    </td>
                  </tr>
                  {starters.map(renderPlayerRow)}
                </>
              )}

              {bench.length > 0 && (
                <>
                  <tr className="bg-[#0D0F13]/60 border-b border-[#23272F]">
                    <td
                      colSpan={13}
                      className="px-3 py-1 text-[10px] font-mono-num uppercase tracking-wider text-[#636B78]"
                    >
                      BENCH ({bench.length})
                    </td>
                  </tr>
                  {bench.map(renderPlayerRow)}
                </>
              )}

              {dnp.length > 0 && (
                <>
                  <tr className="bg-[#0D0F13]/60 border-b border-[#23272F]">
                    <td
                      colSpan={13}
                      className="px-3 py-1 text-[10px] font-mono-num uppercase tracking-wider text-[#636B78]"
                    >
                      INACTIVE / DNP ({dnp.length})
                    </td>
                  </tr>
                  {dnp.map(renderPlayerRow)}
                </>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
