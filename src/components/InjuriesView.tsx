"use client";

import { useMemo, useState } from "react";
import { ExternalLink, FileText, Search } from "lucide-react";
import { SystemBar } from "@/components/SystemBar";
import { NBA_TEAMS } from "@/lib/data/nba-teams";
import type { InjuryReport, InjuryStatus, ProviderMode, ScheduleMode } from "@/lib/types";

interface InjuriesViewProps {
  injuries: InjuryReport[];
  pdfUrl: string | null;
  latencyMs: number;
  schedulerMode: ScheduleMode;
  activeProvider: ProviderMode;
}

type TimelineFilter = "ALL" | "LONG_TERM" | "DAY_TO_DAY";

const STATUS_OPTIONS: Array<InjuryStatus | "ALL"> = [
  "ALL",
  "OUT",
  "DOUBTFUL",
  "QUESTIONABLE",
  "PROBABLE",
  "AVAILABLE",
];

function parseInjuryMeta(rawDetail: string): {
  isSeasonEnding: boolean;
  isLongTerm: boolean;
  isNonInjury: boolean;
  returnDate: string | null;
  diagnosis: string;
  clinicalNote: string | null;
  cleanDetail: string;
} {
  const tagMatch = /^\[([^\]]+)\]\s*(.*)$/.exec(rawDetail);
  const tag = tagMatch ? tagMatch[1] : "";
  const cleanDetail = (tagMatch ? tagMatch[2] : rawDetail).trim();
  const isSeasonEnding = /OUT FOR SEASON/i.test(tag);
  const isLongTerm = isSeasonEnding || /LONG-TERM/i.test(tag);
  const isNonInjury = /\(Non-injury|^G League\s*-|^Cleared to play/i.test(cleanDetail);
  const retMatch = /Est\. Return:\s*(\d{4}-\d{2}-\d{2})/i.exec(tag);
  const sepIdx = cleanDetail.indexOf(" — ");
  const diagnosis = sepIdx > 0 ? cleanDetail.slice(0, sepIdx).trim() : cleanDetail;
  const clinicalNote = sepIdx > 0 ? cleanDetail.slice(sepIdx + 3).trim() : null;
  return {
    isSeasonEnding,
    isLongTerm,
    isNonInjury,
    returnDate: retMatch ? retMatch[1] : null,
    diagnosis,
    clinicalNote,
    cleanDetail,
  };
}

function sourceLinkLabel(url: string): string {
  if (/espn\.com/i.test(url)) return "Chi tiết ESPN";
  if (/\.pdf(?:$|\?)/i.test(url)) return "Xem PDF gốc";
  return "Bài gốc";
}

function statusStyle(status: InjuryStatus): string {
  if (status === "OUT") return "text-[#EF4444] border-[#EF4444]/40 bg-[#EF4444]/10";
  if (status === "DOUBTFUL" || status === "QUESTIONABLE") {
    return "text-[#F59E0B] border-[#F59E0B]/40 bg-[#F59E0B]/10";
  }
  return "text-[#22C55E] border-[#22C55E]/40 bg-[#22C55E]/10";
}

export function InjuriesView({
  injuries,
  pdfUrl,
  latencyMs,
  schedulerMode,
  activeProvider,
}: InjuriesViewProps) {
  const [teamFilter, setTeamFilter] = useState("ALL");
  const [statusFilter, setStatusFilter] = useState<InjuryStatus | "ALL">("ALL");
  const [timelineFilter, setTimelineFilter] = useState<TimelineFilter>("ALL");
  const [sourceFilter, setSourceFilter] = useState("ALL");
  const [query, setQuery] = useState("");

  const enriched = useMemo(
    () =>
      injuries.map((item) => ({
        ...item,
        meta: parseInjuryMeta(item.injury_detail),
      })),
    [injuries],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return enriched.filter((r) => {
      if (teamFilter !== "ALL" && r.team_id !== teamFilter) return false;
      if (statusFilter !== "ALL" && r.status !== statusFilter) return false;
      if (timelineFilter === "LONG_TERM" && !r.meta.isLongTerm) return false;
      if (timelineFilter === "DAY_TO_DAY" && r.meta.isLongTerm) return false;
      if (sourceFilter !== "ALL" && r.source_name !== sourceFilter) return false;
      if (!q) return true;
      return (
        (r.player_name ?? "").toLowerCase().includes(q) ||
        r.injury_detail.toLowerCase().includes(q) ||
        r.team_id.toLowerCase().includes(q) ||
        (r.team_full_name ?? "").toLowerCase().includes(q)
      );
    });
  }, [enriched, teamFilter, statusFilter, timelineFilter, sourceFilter, query]);

  const counts = useMemo(() => {
    return {
      total: enriched.length,
      out: enriched.filter((i) => i.status === "OUT").length,
      longTerm: enriched.filter((i) => i.meta.isLongTerm).length,
      gtd: enriched.filter((i) => i.status === "QUESTIONABLE" || i.status === "DOUBTFUL").length,
      officialPdf: enriched.filter((i) => i.source_name === "NBA Official PDF").length,
    };
  }, [enriched]);

  return (
    <div className="min-h-screen flex flex-col bg-[#090A0C]">
      <SystemBar
        latencyMs={latencyMs}
        schedulerMode={schedulerMode}
        activeProvider={activeProvider}
      />

      <main className="flex-1 w-full max-w-[1600px] mx-auto px-3 lg:px-4 py-4 space-y-4">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#23272F] pb-3">
          <div>
            <h1 className="font-display font-extrabold text-xl tracking-tight text-[#F3F5F8]">
              NBA OFFICIAL INJURY REPORT &amp; LONG-TERM TRACKER
            </h1>
            <p className="text-xs text-[#9BA3B0]">
              Combined NBA Referee CMS PDFs (today &amp; recent slates) + full league ESPN long-term &amp; season-ending injury registry ({counts.total} players).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono-num tabular">
            <span className="px-2 py-1 bg-[#111317] border border-[#23272F] rounded-sm text-[#EF4444]">
              OUT: {counts.out}
            </span>
            <span className="px-2 py-1 bg-[#111317] border border-[#23272F] rounded-sm text-[#3B82F6]">
              LONG-TERM: {counts.longTerm}
            </span>
            <span className="px-2 py-1 bg-[#111317] border border-[#23272F] rounded-sm text-[#F59E0B]">
              GTD / DOUBTFUL: {counts.gtd}
            </span>
            <span className="px-2 py-1 bg-[#111317] border border-[#23272F] rounded-sm text-[#22C55E]">
              OFFICIAL PDF: {counts.officialPdf}
            </span>
            {pdfUrl && (
              <a
                href={pdfUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 px-2 py-1 bg-[#181B20] border border-[#323844] text-[#3B82F6] hover:text-white rounded-sm"
              >
                <FileText className="w-3.5 h-3.5" />
                <span>SOURCE PDF</span>
              </a>
            )}
          </div>
        </div>

        {/* Filter Bar */}
        <div className="bg-[#111317] border border-[#23272F] rounded-sm p-3 space-y-2.5">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center">
            <div className="md:col-span-4 relative">
              <Search className="w-3.5 h-3.5 text-[#636B78] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search player, injury detail, team..."
                data-testid="injury-search-input"
                className="w-full bg-[#090A0C] border border-[#23272F] focus:border-[#3B82F6] outline-none rounded-sm pl-8 pr-2.5 py-1.5 text-xs text-[#F3F5F8] placeholder:text-[#636B78]"
              />
            </div>

            <div className="md:col-span-2">
              <select
                aria-label="Filter by NBA team"
                value={teamFilter}
                onChange={(e) => setTeamFilter(e.target.value)}
                data-testid="injury-team-select"
                className="w-full bg-[#090A0C] border border-[#23272F] rounded-sm px-2.5 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
              >
                <option value="ALL">ALL TEAMS (30)</option>
                {NBA_TEAMS.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id} — {t.full_name}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-2">
              <select
                aria-label="Filter by source"
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                className="w-full bg-[#090A0C] border border-[#23272F] rounded-sm px-2.5 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
              >
                <option value="ALL">ALL SOURCES</option>
                <option value="NBA Official PDF">NBA Official PDF</option>
                <option value="ESPN Injury API">ESPN Injury API</option>
              </select>
            </div>

            <div className="md:col-span-4 flex items-center gap-1 overflow-x-auto cw-scroll">
              {STATUS_OPTIONS.map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setStatusFilter(st)}
                  data-testid={`injury-status-${st}`}
                  className={`px-2 py-1 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer shrink-0 ${
                    statusFilter === st
                      ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                      : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#23272F]/60">
            <div className="flex items-center gap-1.5">
              <span className="text-[10px] font-mono-num uppercase text-[#636B78] mr-1">
                TIMELINE:
              </span>
              {(
                [
                  { id: "ALL", label: "ALL REPORTS" },
                  { id: "LONG_TERM", label: "LONG-TERM / SEASON" },
                  { id: "DAY_TO_DAY", label: "SHORT-TERM / GTD" },
                ] as Array<{ id: TimelineFilter; label: string }>
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setTimelineFilter(opt.id)}
                  data-testid={`injury-timeline-${opt.id}`}
                  className={`px-2 py-0.5 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer ${
                    timelineFilter === opt.id
                      ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                      : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <span className="text-[10px] font-mono-num tabular text-[#636B78]">
              SHOWING {filtered.length} OF {counts.total} PLAYERS
            </span>
          </div>
        </div>

        {/* Injury Table */}
        <section className="bg-[#111317] border border-[#23272F] rounded-sm overflow-hidden">
          <div className="overflow-x-auto cw-scroll">
            <table
              data-testid="injuries-table"
              className="w-full border-collapse text-xs text-left min-w-[780px]"
            >
              <thead>
                <tr className="border-b border-[#23272F] bg-[#0D0F13] text-[10px] font-mono-num uppercase text-[#636B78]">
                  <th className="px-3 py-2">TEAM</th>
                  <th className="px-3 py-2">PLAYER</th>
                  <th className="px-3 py-2">STATUS</th>
                  <th className="px-3 py-2">INJURY / RECOVERY TIMELINE</th>
                  <th className="px-3 py-2">REPORTED</th>
                  <th className="px-3 py-2">SOURCE</th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-3 py-8 text-center font-mono-num text-[#636B78]"
                    >
                      NO INJURY RECORDS MATCH CURRENT FILTERS
                    </td>
                  </tr>
                ) : (
                  filtered.map((item) => {
                    const hasSourceUrl = Boolean(
                      item.source_url && /^https?:\/\//i.test(item.source_url),
                    );
                    return (
                      <tr
                        key={item.id}
                        data-testid="injury-table-row"
                        className="border-b border-[#23272F]/60 hover:bg-[#181B20] transition-colors"
                      >
                        <td className="px-3 py-2 align-top">
                          <div className="flex items-center gap-2">
                            <span
                              className="w-1.5 h-3.5 shrink-0"
                              style={{ backgroundColor: item.team_color || "#3B82F6" }}
                            />
                            <span className="font-display font-bold text-[#F3F5F8]">
                              {item.team_id}
                            </span>
                          </div>
                        </td>
                        <td className="px-3 py-2 font-medium text-[#F3F5F8] whitespace-nowrap align-top">
                          {item.player_name}
                        </td>
                        <td className="px-3 py-2 align-top">
                          <div className="flex flex-wrap items-center gap-1">
                            <span
                              className={`inline-block px-1.5 py-0.5 text-[10px] font-mono-num font-bold uppercase border rounded-sm ${statusStyle(
                                item.status,
                              )}`}
                            >
                              {item.status}
                            </span>
                            {item.meta.isSeasonEnding ? (
                              <span className="inline-block px-1.5 py-0.5 text-[10px] font-mono-num font-bold uppercase border border-[#EF4444]/40 bg-[#EF4444]/10 text-[#EF4444] rounded-sm">
                                SEASON
                              </span>
                            ) : item.meta.isLongTerm ? (
                              <span className="inline-block px-1.5 py-0.5 text-[10px] font-mono-num font-bold uppercase border border-[#3B82F6]/40 bg-[#3B82F6]/10 text-[#3B82F6] rounded-sm">
                                LONG-TERM
                              </span>
                            ) : item.meta.isNonInjury ? (
                              <span className="inline-block px-1.5 py-0.5 text-[10px] font-mono-num uppercase border border-[#323844] bg-[#181B20] text-[#9BA3B0] rounded-sm">
                                NON-INJURY
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td className="px-3 py-2 max-w-lg align-top">
                          <div className="flex flex-wrap items-center gap-1.5">
                            {item.meta.returnDate && (
                              <span className="inline-block px-1.5 py-0.5 text-[10px] font-mono-num border border-[#323844] bg-[#181B20] text-[#F3F5F8] rounded-sm">
                                EST. RET {item.meta.returnDate}
                              </span>
                            )}
                            <span className="text-[#F3F5F8] font-medium">
                              {item.meta.diagnosis}
                            </span>
                          </div>
                          {item.meta.clinicalNote && (
                            <p className="text-[11px] text-[#9BA3B0] leading-relaxed mt-0.5">
                              {item.meta.clinicalNote}
                            </p>
                          )}
                        </td>
                        <td className="px-3 py-2 font-mono-num tabular text-[#636B78] whitespace-nowrap align-top">
                          {item.report_date}
                        </td>
                        <td className="px-3 py-2 font-mono-num text-[11px] whitespace-nowrap align-top">
                          <div
                            className={
                              item.source_name === "NBA Official PDF"
                                ? "text-[#22C55E]"
                                : "text-[#9BA3B0]"
                            }
                          >
                            {item.source_name}
                          </div>
                          {hasSourceUrl && (
                            <a
                              href={item.source_url!}
                              target="_blank"
                              rel="noopener noreferrer"
                              data-testid="injury-source-link"
                              className="inline-flex items-center gap-1 mt-0.5 text-[10px] text-[#3B82F6] hover:underline"
                            >
                              <span>{sourceLinkLabel(item.source_url!)}</span>
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </main>
    </div>
  );
}
