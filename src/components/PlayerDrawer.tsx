"use client";

import { useEffect, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import {
  computeDoubleTriple,
  computeEspnFpts,
  computeSleeperFpts,
  computeYahooFpts,
} from "@/lib/fantasy/scoring";
import type {
  BoxScoreRow,
  InjuryReport,
  Player,
  Team,
  TelemetryPolicySnapshot,
} from "@/lib/types";

interface PlayerDrawerProps {
  playerId: string | null;
  onClose: () => void;
}

interface PlayerApiPayload {
  player: Player;
  team: Team | null;
  recentBoxScore: BoxScoreRow | null;
  injuries: InjuryReport[];
  telemetryPolicy?: TelemetryPolicySnapshot;
}

export function PlayerDrawer({ playerId, onClose }: PlayerDrawerProps) {
  const [loaded, setLoaded] = useState<{
    playerId: string;
    payload: PlayerApiPayload | null;
    failed: boolean;
  } | null>(null);

  useEffect(() => {
    if (!playerId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [playerId, onClose]);

  useEffect(() => {
    if (!playerId) return;
    let cancelled = false;
    fetch(`/api/players/${encodeURIComponent(playerId)}`)
      .then((res) => (res.ok ? (res.json() as Promise<PlayerApiPayload>) : null))
      .then((payload: PlayerApiPayload | null) => {
        if (!cancelled) {
          setLoaded({ playerId, payload, failed: payload === null });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoaded({ playerId, payload: null, failed: true });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [playerId]);

  if (!playerId) return null;

  const isCurrent = loaded?.playerId === playerId;
  const data = isCurrent ? loaded.payload : null;
  const failed = isCurrent ? loaded.failed : false;
  const loading = !isCurrent;

  const p = data?.player;
  const team = data?.team;
  const avg = p?.season_averages ?? {};
  const contract = p?.contract_summary ?? {};
  const policy = data?.telemetryPolicy;
  const latestInj = data?.injuries?.[0];

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      {/* Backdrop */}
      <div
        className="fixed inset-0 bg-black/60"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Slide-over drawer */}
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Player Contract and Season Telemetry"
        data-testid="player-drawer"
        className="relative z-10 w-full max-w-md h-full bg-[#111317] border-l border-[#23272F] flex flex-col overflow-y-auto cw-scroll"
      >
        <div
          className="h-1.5 w-full shrink-0"
          style={{ backgroundColor: team?.primary_color || "#3B82F6" }}
        />

        <div className="px-4 py-3 border-b border-[#23272F] flex items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-[11px] font-mono-num uppercase text-[#9BA3B0] mb-0.5">
              <span>{team?.id ?? p?.team_id ?? "NBA"}</span>
              {p?.jersey_number && <span>#{p.jersey_number}</span>}
              {p?.position && <span>{p.position}</span>}
              {p?.is_two_way && (
                <span className="px-1.5 py-0.2 bg-[#3B82F6]/15 text-[#3B82F6] border border-[#3B82F6]/40 rounded-sm text-[10px]">
                  TWO-WAY
                </span>
              )}
            </div>
            <h2 className="font-display font-bold text-lg text-[#F3F5F8]">
              {loading
                ? "Loading player telemetry..."
                : failed
                  ? "Player Profile Syncing"
                  : p?.full_name ?? "Player Profile"}
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            data-testid="player-drawer-close"
            aria-label="Close player drawer"
            className="p-1.5 border border-[#23272F] bg-[#181B20] text-[#9BA3B0] hover:text-[#F3F5F8] rounded-sm cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 space-y-4">
          {loading ? (
            <div className="space-y-3">
              <div className="h-20 bg-[#181B20] border border-[#23272F] rounded-sm" />
              <div className="h-28 bg-[#181B20] border border-[#23272F] rounded-sm" />
            </div>
          ) : failed || !p ? (
            <div className="bg-[#181B20] border border-[#23272F] rounded-sm p-4 text-xs text-[#9BA3B0] space-y-1.5">
              <div className="font-mono-num uppercase text-[11px] text-[#F3F5F8]">
                ROSTER TELEMETRY SYNCING
              </div>
              <p>
                This player just checked into a live game and their contract/season profile is syncing in the next background cycle. Close and reopen in a moment.
              </p>
            </div>
          ) : (
            <>
              {/* Contract & CBA Cap Profile */}
              <section className="bg-[#181B20] border border-[#23272F] rounded-sm p-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9BA3B0]">
                    CONTRACT &amp; CBA CAP PROFILE
                  </span>
                  <span className="text-[10px] font-mono-num text-[#636B78]">
                    {contract.source ?? "CBA FEED"}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2.5 text-xs">
                  <div className="bg-[#111317] border border-[#23272F] p-2 rounded-sm">
                    <div className="text-[10px] text-[#636B78] uppercase">2026-27 SALARY</div>
                    <div className="font-mono-num tabular text-sm font-bold text-[#F3F5F8] mt-0.5">
                      {contract.salary_current ?? "N/A"}
                    </div>
                  </div>
                  <div className="bg-[#111317] border border-[#23272F] p-2 rounded-sm">
                    <div className="text-[10px] text-[#636B78] uppercase">CAP HIT / YRS LEFT</div>
                    <div className="font-mono-num tabular text-sm font-bold text-[#F3F5F8] mt-0.5">
                      {contract.cap_hit_pct ? `${contract.cap_hit_pct}%` : "—"} /{" "}
                      {contract.years_remaining != null ? `${contract.years_remaining}Y` : "—"}
                    </div>
                  </div>
                </div>

                <div className="mt-2.5 text-xs text-[#9BA3B0] space-y-1">
                  <div>
                    <span className="text-[#636B78] uppercase text-[10px] mr-1.5">TYPE:</span>
                    <span className="text-[#F3F5F8] font-medium">
                      {contract.contract_type ?? "Standard NBA Contract"}
                    </span>
                  </div>
                  {contract.apron_note && (
                    <div className="text-[11px] text-[#9BA3B0]">{contract.apron_note}</div>
                  )}
                  <div
                    data-testid="contract-sync-policy"
                    className="pt-1.5 mt-1.5 border-t border-[#23272F] text-[10px] font-mono-num text-[#636B78] uppercase"
                  >
                    {policy?.contracts.isOpen
                      ? `TRANSFER WINDOW ACTIVE · ${policy.contracts.window}`
                      : `TRANSFER WINDOW ONLY · NEXT: ${policy?.contracts.nextWindowStart ?? "2027-01-15"}`}
                    {contract.synced_at ? ` · SYNCED ${contract.synced_at.slice(0, 10)}` : ""}
                  </div>
                </div>
              </section>

              {/* Season Averages */}
              <section className="bg-[#181B20] border border-[#23272F] rounded-sm p-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9BA3B0]">
                    SEASON AVERAGES ({avg.season ?? "2026-27"})
                  </span>
                  <span className="text-[10px] font-mono-num tabular text-[#636B78]">
                    GP: {avg.gp ?? 0} | MIN: {avg.min ?? "0.0"}
                  </span>
                </div>

                <div className="grid grid-cols-4 gap-2 text-center">
                  {[
                    { k: "PPG", v: avg.pts?.toFixed(1) ?? "—" },
                    { k: "RPG", v: avg.reb?.toFixed(1) ?? "—" },
                    { k: "APG", v: avg.ast?.toFixed(1) ?? "—" },
                    { k: "TS%", v: avg.ts_pct ? `${avg.ts_pct.toFixed(1)}%` : "—" },
                    { k: "FG%", v: avg.fg_pct ? `${avg.fg_pct.toFixed(1)}%` : "—" },
                    { k: "3P%", v: avg.fg3_pct ? `${avg.fg3_pct.toFixed(1)}%` : "—" },
                    { k: "FT%", v: avg.ft_pct ? `${avg.ft_pct.toFixed(1)}%` : "—" },
                    { k: "BPG", v: avg.blk?.toFixed(1) ?? "—" },
                  ].map((stat) => (
                    <div
                      key={stat.k}
                      className="bg-[#111317] border border-[#23272F] py-1.5 px-1 rounded-sm"
                    >
                      <div className="text-[10px] text-[#636B78] font-mono-num">{stat.k}</div>
                      <div className="text-xs font-mono-num tabular font-semibold text-[#F3F5F8] mt-0.5">
                        {stat.v}
                      </div>
                    </div>
                  ))}
                </div>

                <div
                  data-testid="season-avg-sync-policy"
                  className="mt-2 pt-1.5 border-t border-[#23272F] text-[10px] font-mono-num text-[#636B78] uppercase flex items-center justify-between gap-2"
                >
                  <span>POST-GAME FINAL SYNC</span>
                  <span>
                    {avg.synced_at
                      ? `UPDATED ${avg.synced_at.slice(0, 10)}`
                      : "UPDATES AFTER FINAL"}
                  </span>
                </div>
              </section>

              {/* Latest Game Line */}
              {data?.recentBoxScore && (() => {
                const bs = data.recentBoxScore;
                const { dd, td } = computeDoubleTriple(bs);
                const fY = computeYahooFpts(bs);
                const fE = computeEspnFpts(bs);
                const fS = computeSleeperFpts(bs, dd, td);
                return (
                  <section className="bg-[#181B20] border border-[#23272F] rounded-sm p-3 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold uppercase tracking-wider text-[#9BA3B0]">
                        LATEST GAME TELEMETRY
                      </span>
                      {(dd > 0 || td > 0) && (
                        <span className="px-1.5 py-0.5 text-[9px] font-mono-num font-bold uppercase border border-[#F59E0B]/40 bg-[#F59E0B]/10 text-[#F59E0B] rounded-sm">
                          {td > 0 ? "TRIPLE-DOUBLE" : "DOUBLE-DOUBLE"}
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-5 gap-2 text-center font-mono-num tabular">
                      <div>
                        <div className="text-[10px] text-[#636B78]">PTS</div>
                        <div className="text-sm font-bold text-[#F3F5F8]">{bs.pts}</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[#636B78]">REB</div>
                        <div className="text-sm font-semibold text-[#F3F5F8]">{bs.reb}</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[#636B78]">AST</div>
                        <div className="text-sm font-semibold text-[#F3F5F8]">{bs.ast}</div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[#636B78]">+/-</div>
                        <div className="text-sm font-semibold text-[#F3F5F8]">
                          {bs.plus_minus > 0 ? `+${bs.plus_minus}` : bs.plus_minus}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[#636B78]">TS%</div>
                        <div className="text-sm font-semibold text-[#22C55E]">
                          {bs.ts_pct.toFixed(1)}%
                        </div>
                      </div>
                    </div>
                    <div className="pt-2 border-t border-[#23272F] grid grid-cols-3 gap-2 text-center font-mono-num tabular text-[11px]">
                      <div className="bg-[#111317] border border-[#23272F] py-1 px-1.5 rounded-sm">
                        <div className="text-[9px] text-[#636B78]">YAHOO FPTS</div>
                        <div className="font-bold text-[#22C55E]">{fY.toFixed(1)}</div>
                      </div>
                      <div className="bg-[#111317] border border-[#23272F] py-1 px-1.5 rounded-sm">
                        <div className="text-[9px] text-[#636B78]">ESPN FPTS</div>
                        <div className="font-bold text-[#3B82F6]">{fE.toFixed(1)}</div>
                      </div>
                      <div className="bg-[#111317] border border-[#23272F] py-1 px-1.5 rounded-sm">
                        <div className="text-[9px] text-[#636B78]">SLEEPER</div>
                        <div className="font-bold text-[#F59E0B]">{fS.toFixed(1)}</div>
                      </div>
                    </div>
                  </section>
                );
              })()}

              {/* Injury Note */}
              <section className="bg-[#181B20] border border-[#23272F] rounded-sm p-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-[#9BA3B0] mb-1.5">
                  MEDICAL / AVAILABILITY STATUS
                </div>
                {latestInj ? (() => {
                  const tagMatch = /^\[([^\]]+)\]\s*(.*)$/.exec(latestInj.injury_detail);
                  const tag = tagMatch ? tagMatch[1] : "";
                  const cleanText = (tagMatch ? tagMatch[2] : latestInj.injury_detail).trim();
                  const isSeason = /OUT FOR SEASON/i.test(tag);
                  const isLong = isSeason || /LONG-TERM/i.test(tag);
                  const retMatch = /Est\. Return:\s*(\d{4}-\d{2}-\d{2})/i.exec(tag);
                  const sepIdx = cleanText.indexOf(" — ");
                  const diagnosis = sepIdx > 0 ? cleanText.slice(0, sepIdx).trim() : cleanText;
                  const note = sepIdx > 0 ? cleanText.slice(sepIdx + 3).trim() : null;
                  const hasUrl = Boolean(latestInj.source_url && /^https?:\/\//i.test(latestInj.source_url));
                  return (
                    <div className="text-xs space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`px-1.5 py-0.5 text-[10px] font-mono-num font-bold uppercase rounded-sm border ${
                            latestInj.status === "OUT"
                              ? "text-[#EF4444] border-[#EF4444]/40 bg-[#EF4444]/10"
                              : latestInj.status === "QUESTIONABLE" || latestInj.status === "DOUBTFUL"
                                ? "text-[#F59E0B] border-[#F59E0B]/40 bg-[#F59E0B]/10"
                                : "text-[#22C55E] border-[#22C55E]/40 bg-[#22C55E]/10"
                          }`}
                        >
                          {latestInj.status}
                        </span>
                        {isLong && (
                          <span className="px-1.5 py-0.5 text-[10px] font-mono-num font-bold uppercase rounded-sm border border-[#3B82F6]/40 bg-[#3B82F6]/10 text-[#3B82F6]">
                            {isSeason ? "OUT FOR SEASON" : "LONG-TERM"}
                          </span>
                        )}
                        {retMatch && (
                          <span className="px-1.5 py-0.5 text-[10px] font-mono-num border border-[#323844] bg-[#111317] text-[#F3F5F8] rounded-sm">
                            EST. RET {retMatch[1]}
                          </span>
                        )}
                        <span className="text-[10px] font-mono-num text-[#636B78]">
                          {latestInj.source_name} ({latestInj.report_date})
                        </span>
                      </div>
                      <p className="text-[#F3F5F8] font-medium">{diagnosis}</p>
                      {note && <p className="text-[11px] text-[#9BA3B0] leading-relaxed">{note}</p>}
                      {hasUrl && (
                        <a
                          href={latestInj.source_url!}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-[11px] font-mono-num text-[#3B82F6] hover:underline"
                        >
                          <span>Xem bài báo cáo gốc</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  );
                })() : (
                  <div className="text-xs text-[#22C55E] font-mono-num">
                    ACTIVE — NO INJURY DESIGNATION REPORTED
                  </div>
                )}
              </section>
            </>
          )}
        </div>
      </aside>
    </div>
  );
}
