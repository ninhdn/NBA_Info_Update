"use client";

import { useState } from "react";
import type { GameWithTeams, LeadSparklinePoint } from "@/lib/types";

interface LeadSparklineProps {
  game: GameWithTeams;
}

export function LeadSparkline({ game }: LeadSparklineProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const points: LeadSparklinePoint[] = game.lead_sparkline ?? [];

  if (game.status === "SCHEDULED" || points.length < 2) {
    const away = game.away_team;
    const home = game.home_team;
    const rows = [
      { label: "RECORD", away: `${away.wins}-${away.losses}`, home: `${home.wins}-${home.losses}` },
      { label: "OFFENSE (PPG)", away: away.ortg.toFixed(1), home: home.ortg.toFixed(1) },
      { label: "DEFENSE (OPPG)", away: away.drtg.toFixed(1), home: home.drtg.toFixed(1) },
      {
        label: "NET DIFF",
        away: `${away.net_rtg >= 0 ? "+" : ""}${away.net_rtg.toFixed(1)}`,
        home: `${home.net_rtg >= 0 ? "+" : ""}${home.net_rtg.toFixed(1)}`,
      },
      { label: "LAST 10 / STREAK", away: `${away.last_10} (${away.streak})`, home: `${home.last_10} (${home.streak})` },
    ];
    return (
      <div className="bg-[#111317] border border-[#23272F] rounded-sm p-3">
        <div className="flex items-center justify-between mb-2">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9BA3B0]">
            PRE-GAME TELEMETRY COMPARISON
          </span>
          <span className="text-[10px] font-mono-num text-[#636B78]">
            TIPOFF PENDING
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-5 gap-2">
          {rows.map((r) => (
            <div key={r.label} className="bg-[#181B20] border border-[#23272F] px-2.5 py-2 rounded-sm">
              <div className="text-[10px] text-[#636B78] uppercase tracking-wider mb-1">
                {r.label}
              </div>
              <div className="flex items-center justify-between text-xs font-mono-num tabular">
                <span className="text-[#F3F5F8] font-semibold">{r.away}</span>
                <span className="text-[#636B78]">vs</span>
                <span className="text-[#F3F5F8] font-semibold">{r.home}</span>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  const width = 640;
  const height = 120;
  const padX = 8;
  const padY = 12;
  const midY = height / 2;
  const maxAbs = Math.max(10, ...points.map((p) => Math.abs(p.diff)));

  const coords = points.map((p, i) => {
    const x = padX + (i / Math.max(1, points.length - 1)) * (width - padX * 2);
    const y = midY - (p.diff / maxAbs) * (midY - padY);
    return { x, y, point: p };
  });

  const linePath = coords
    .map((c, i) => `${i === 0 ? "M" : "L"} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
    .join(" ");

  const areaPath = `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${midY} L ${coords[0].x.toFixed(1)} ${midY} Z`;
  const activeCoord = hoverIdx !== null ? coords[hoverIdx] : coords[coords.length - 1];
  const activeDiff = activeCoord.point.diff;
  const activeLeader =
    activeDiff > 0
      ? `${game.home_team_id} +${activeDiff}`
      : activeDiff < 0
        ? `${game.away_team_id} +${Math.abs(activeDiff)}`
        : "TIED";

  return (
    <div className="bg-[#111317] border border-[#23272F] rounded-sm p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
        <div className="flex items-center gap-3">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9BA3B0]">
            LEAD DIFFERENTIAL SPARKLINE
          </span>
          <span className="text-[11px] font-mono-num tabular text-[#F3F5F8]">
            Q{activeCoord.point.period} {activeCoord.point.clock} | {activeLeader} ({activeCoord.point.awayScore}-{activeCoord.point.homeScore})
          </span>
        </div>

        <div className="flex items-center gap-4 text-[11px] font-mono-num tabular">
          <span className="text-[#9BA3B0]">
            LEAD CHANGES: <strong className="text-[#F3F5F8]">{game.lead_changes}</strong>
          </span>
          <span className="text-[#9BA3B0]">
            MAX LEAD: <strong className="text-[#F3F5F8]">{game.max_lead}</strong>
          </span>
        </div>
      </div>

      <div className="relative w-full">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-28 select-none overflow-visible"
          role="img"
          aria-label="Game lead differential chart"
          onMouseLeave={() => setHoverIdx(null)}
        >
          <defs>
            <clipPath id={`clip-home-${game.game_id}`}>
              <rect x="0" y="0" width={width} height={midY} />
            </clipPath>
            <clipPath id={`clip-away-${game.game_id}`}>
              <rect x="0" y={midY} width={width} height={midY} />
            </clipPath>
          </defs>

          {/* Horizontal reference lines */}
          <line x1={padX} y1={padY} x2={width - padX} y2={padY} stroke="#1D2129" strokeWidth="1" />
          <line
            x1={padX}
            y1={midY}
            x2={width - padX}
            y2={midY}
            stroke="#323844"
            strokeWidth="1"
            strokeDasharray="3 3"
          />
          <line
            x1={padX}
            y1={height - padY}
            x2={width - padX}
            y2={height - padY}
            stroke="#1D2129"
            strokeWidth="1"
          />

          {/* Home positive area & Away negative area */}
          <path
            d={areaPath}
            fill={game.home_team.primary_color}
            fillOpacity="0.22"
            clipPath={`url(#clip-home-${game.game_id})`}
          />
          <path
            d={areaPath}
            fill={game.away_team.primary_color}
            fillOpacity="0.22"
            clipPath={`url(#clip-away-${game.game_id})`}
          />

          {/* Main sparkline */}
          <path
            d={linePath}
            fill="none"
            stroke="#E5E7EB"
            strokeWidth="1.75"
            strokeLinejoin="round"
          />

          {/* Team labels */}
          <text x={padX + 2} y={padY + 9} fill="#9BA3B0" fontSize="9" fontFamily="monospace">
            {game.home_team_id} +{maxAbs}
          </text>
          <text
            x={padX + 2}
            y={height - padY - 3}
            fill="#9BA3B0"
            fontSize="9"
            fontFamily="monospace"
          >
            {game.away_team_id} +{maxAbs}
          </text>

          {/* Active hover marker */}
          <line
            x1={activeCoord.x}
            y1={padY}
            x2={activeCoord.x}
            y2={height - padY}
            stroke="#3B82F6"
            strokeWidth="1"
            strokeOpacity="0.5"
          />
          <circle
            cx={activeCoord.x}
            cy={activeCoord.y}
            r="3.5"
            fill={activeDiff >= 0 ? game.home_team.primary_color : game.away_team.primary_color}
            stroke="#F3F5F8"
            strokeWidth="1.5"
          />

          {/* Invisible hover hit targets */}
          {coords.map((c, idx) => (
            <rect
              key={idx}
              x={c.x - (width / coords.length) / 2}
              y={0}
              width={Math.max(6, width / coords.length)}
              height={height}
              fill="transparent"
              onMouseEnter={() => setHoverIdx(idx)}
            />
          ))}
        </svg>
      </div>
    </div>
  );
}
