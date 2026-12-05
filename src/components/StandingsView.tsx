"use client";

import { Fragment, useMemo, useState } from "react";
import { SystemBar } from "@/components/SystemBar";
import type { ProviderMode, ScheduleMode, Team } from "@/lib/types";

interface StandingsViewProps {
  east: Team[];
  west: Team[];
  latencyMs: number;
  schedulerMode: ScheduleMode;
  activeProvider: ProviderMode;
}

type SortKey = "seed" | "win_pct" | "net_rtg" | "ortg" | "drtg";

function sortTeams(list: Team[], sortBy: SortKey): Team[] {
  const copy = [...list];
  if (sortBy === "seed") {
    return copy.sort((a, b) => b.win_pct - a.win_pct || b.wins - a.wins || b.net_rtg - a.net_rtg);
  }
  if (sortBy === "win_pct") {
    return copy.sort((a, b) => b.win_pct - a.win_pct);
  }
  if (sortBy === "net_rtg") {
    return copy.sort((a, b) => b.net_rtg - a.net_rtg);
  }
  if (sortBy === "ortg") {
    return copy.sort((a, b) => b.ortg - a.ortg);
  }
  return copy.sort((a, b) => a.drtg - b.drtg);
}

export function StandingsView({
  east,
  west,
  latencyMs,
  schedulerMode,
  activeProvider,
}: StandingsViewProps) {
  const [sortBy, setSortBy] = useState<SortKey>("seed");

  const eastSorted = useMemo(() => sortTeams(east, sortBy), [east, sortBy]);
  const westSorted = useMemo(() => sortTeams(west, sortBy), [west, sortBy]);

  const renderConference = (title: string, teams: Team[]) => (
    <section
      data-testid={`standings-conf-${title.toLowerCase().includes("east") ? "east" : "west"}`}
      className="bg-[#111317] border border-[#23272F] rounded-sm overflow-hidden"
    >
      <div className="px-3 py-2.5 border-b border-[#23272F] bg-[#14171C] flex items-center justify-between">
        <h2 className="font-display font-bold text-sm uppercase tracking-wider text-[#F3F5F8]">
          {title}
        </h2>
        <span className="text-[10px] font-mono-num text-[#636B78]">15 FRANCHISES</span>
      </div>

      <div className="overflow-x-auto cw-scroll">
        <table className="w-full border-collapse text-xs font-mono-num tabular">
          <thead>
            <tr className="border-b border-[#23272F] bg-[#0D0F13] text-[10px] uppercase text-[#636B78]">
              <th className="px-2.5 py-2 text-left w-8">#</th>
              <th className="px-2.5 py-2 text-left">TEAM</th>
              <th className="px-2 py-2 text-right">W</th>
              <th className="px-2 py-2 text-right">L</th>
              <th className="px-2 py-2 text-right">PCT</th>
              <th className="px-2 py-2 text-right">GB</th>
              <th className="px-2 py-2 text-right">ORtg</th>
              <th className="px-2 py-2 text-right">DRtg</th>
              <th className="px-2 py-2 text-right">NET</th>
              <th className="px-2 py-2 text-right">L10</th>
              <th className="px-2 py-2 text-right">STRK</th>
            </tr>
          </thead>
          <tbody>
            {teams.map((t, idx) => {
              const rank = idx + 1;
              const isPlayInCutoffTop = sortBy === "seed" && rank === 7;
              const isPlayInCutoffBottom = sortBy === "seed" && rank === 11;

              return (
                <Fragment key={t.id}>
                  {isPlayInCutoffTop && (
                    <tr
                      data-testid="playin-divider-top"
                      className="bg-[#F59E0B]/10 border-y border-dashed border-[#F59E0B]/60"
                    >
                      <td
                        colSpan={11}
                        className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-[#F59E0B]"
                      >
                        PLAY-IN TOURNAMENT ZONE (SEEDS 7 - 10)
                      </td>
                    </tr>
                  )}
                  {isPlayInCutoffBottom && (
                    <tr
                      data-testid="playin-divider-bottom"
                      className="bg-[#EF4444]/10 border-y border-dashed border-[#EF4444]/50"
                    >
                      <td
                        colSpan={11}
                        className="px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-[#EF4444]"
                      >
                        OUTSIDE PLAY-IN / LOTTERY CUTOFF (SEEDS 11 - 15)
                      </td>
                    </tr>
                  )}
                  <tr className="border-b border-[#23272F]/60 hover:bg-[#181B20] transition-colors">
                    <td className="px-2.5 py-2 text-[#636B78]">{rank}</td>
                    <td className="px-2.5 py-2">
                      <div className="flex items-center gap-2 min-w-[140px]">
                        <span
                          className="w-1.5 h-3.5 shrink-0"
                          style={{ backgroundColor: t.primary_color }}
                        />
                        <span className="font-display font-bold text-[#F3F5F8]">{t.id}</span>
                        <span className="font-sans text-[11px] text-[#9BA3B0] truncate hidden sm:inline">
                          {t.full_name}
                        </span>
                      </div>
                    </td>
                    <td className="px-2 py-2 text-right text-[#F3F5F8] font-semibold">
                      {t.wins}
                    </td>
                    <td className="px-2 py-2 text-right text-[#9BA3B0]">{t.losses}</td>
                    <td className="px-2 py-2 text-right text-[#F3F5F8]">
                      {t.win_pct.toFixed(3)}
                    </td>
                    <td className="px-2 py-2 text-right text-[#9BA3B0]">
                      {t.games_back === 0 ? "—" : t.games_back.toFixed(1)}
                    </td>
                    <td className="px-2 py-2 text-right text-[#9BA3B0]">{t.ortg.toFixed(1)}</td>
                    <td className="px-2 py-2 text-right text-[#9BA3B0]">{t.drtg.toFixed(1)}</td>
                    <td
                      className={`px-2 py-2 text-right font-semibold ${
                        t.net_rtg > 0
                          ? "text-[#22C55E]"
                          : t.net_rtg < 0
                            ? "text-[#EF4444]"
                            : "text-[#9BA3B0]"
                      }`}
                    >
                      {t.net_rtg >= 0 ? `+${t.net_rtg.toFixed(1)}` : t.net_rtg.toFixed(1)}
                    </td>
                    <td className="px-2 py-2 text-right text-[#9BA3B0]">{t.last_10}</td>
                    <td className="px-2 py-2 text-right text-[#F3F5F8]">{t.streak}</td>
                  </tr>
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#090A0C]">
      <SystemBar
        latencyMs={latencyMs}
        schedulerMode={schedulerMode}
        activeProvider={activeProvider}
      />

      <main className="flex-1 w-full max-w-[1600px] mx-auto px-3 lg:px-4 py-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#23272F] pb-3">
          <div>
            <h1 className="font-display font-extrabold text-xl tracking-tight text-[#F3F5F8]">
              NBA CONFERENCE STANDINGS
            </h1>
            <p className="text-xs text-[#9BA3B0]">
              Seeds 1-6 clinch Playoffs directly; Seeds 7-10 compete in Play-In Tournament.
            </p>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="text-[10px] font-mono-num uppercase text-[#636B78] mr-1">
              SORT BY:
            </span>
            {(
              [
                { id: "seed", label: "SEED" },
                { id: "net_rtg", label: "NET" },
                { id: "ortg", label: "ORtg" },
                { id: "drtg", label: "DRtg" },
              ] as Array<{ id: SortKey; label: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setSortBy(opt.id)}
                className={`px-2 py-1 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer ${
                  sortBy === opt.id
                    ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                    : "border-[#23272F] bg-[#111317] text-[#9BA3B0] hover:text-[#F3F5F8]"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {renderConference("EASTERN CONFERENCE", eastSorted)}
          {renderConference("WESTERN CONFERENCE", westSorted)}
        </div>
      </main>
    </div>
  );
}
