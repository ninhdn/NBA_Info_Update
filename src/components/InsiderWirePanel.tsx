"use client";

import { useEffect, useMemo, useState } from "react";
import { ExternalLink, Search } from "lucide-react";
import type { WireCategory, WireItem } from "@/lib/types";

interface InsiderWirePanelProps {
  items: WireItem[];
  initialNowMs: number;
}

const CATEGORIES: Array<{ id: WireCategory | "ALL"; label: string }> = [
  { id: "ALL", label: "ALL" },
  { id: "TRADE", label: "TRADE" },
  { id: "SIGNING", label: "SIGN" },
  { id: "WAIVER", label: "WAIVE" },
  { id: "INJURY", label: "INJ" },
  { id: "SIDELINE", label: "WIRE" },
];

function badgeTone(cat: WireCategory): string {
  switch (cat) {
    case "TRADE":
      return "text-[#3B82F6] border-[#3B82F6]/40 bg-[#3B82F6]/10";
    case "INJURY":
      return "text-[#EF4444] border-[#EF4444]/40 bg-[#EF4444]/10";
    case "SIGNING":
      return "text-[#22C55E] border-[#22C55E]/40 bg-[#22C55E]/10";
    case "WAIVER":
      return "text-[#F59E0B] border-[#F59E0B]/40 bg-[#F59E0B]/10";
    default:
      return "text-[#9BA3B0] border-[#323844] bg-[#181B20]";
  }
}

function formatRelTime(iso: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  return iso.slice(5, 10);
}

export function InsiderWirePanel({ items, initialNowMs }: InsiderWirePanelProps) {
  const [category, setCategory] = useState<WireCategory | "ALL">("ALL");
  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(initialNowMs);

  useEffect(() => {
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(id);
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (category !== "ALL" && item.category !== category) return false;
      if (!q) return true;
      return (
        item.headline_vi.toLowerCase().includes(q) ||
        item.summary_vi.toLowerCase().includes(q) ||
        item.primary_source.toLowerCase().includes(q) ||
        item.related_teams.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [items, category, search]);

  return (
    <aside
      aria-label="NBA Insider Wire"
      data-testid="insider-wire-panel"
      className="bg-[#111317] border border-[#23272F] rounded-sm flex flex-col h-full lg:max-h-[calc(100vh-148px)]"
    >
      {/* Header */}
      <div className="px-3 py-2.5 border-b border-[#23272F] bg-[#14171C] space-y-2 shrink-0">
        <div className="flex items-center justify-between">
          <h2 className="font-display font-bold text-xs uppercase tracking-wider text-[#F3F5F8]">
            NBA INSIDER WIRE
          </h2>
          <span className="text-[10px] font-mono-num tabular text-[#636B78]">
            {filtered.length} ITEMS
          </span>
        </div>

        {/* Instant Search */}
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[#636B78] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter player, team (LAL, BOS), term..."
            data-testid="wire-search-input"
            className="w-full bg-[#090A0C] border border-[#23272F] focus:border-[#3B82F6] outline-none rounded-sm pl-8 pr-2.5 py-1.5 text-xs text-[#F3F5F8] placeholder:text-[#636B78]"
          />
        </div>

        {/* Category Filter Tabs */}
        <div className="flex items-center gap-1 overflow-x-auto cw-scroll pb-0.5">
          {CATEGORIES.map((c) => {
            const active = category === c.id;
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => setCategory(c.id)}
                data-testid={`wire-filter-${c.id}`}
                className={`px-2 py-0.5 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer transition-colors shrink-0 ${
                  active
                    ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                    : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                }`}
              >
                {c.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Feed Items */}
      <div className="flex-1 overflow-y-auto cw-scroll divide-y divide-[#23272F]">
        {filtered.length === 0 ? (
          <div className="p-6 text-center text-xs font-mono-num text-[#636B78]">
            NO WIRE ITEMS MATCH FILTER
          </div>
        ) : (
          filtered.map((item) => {
            const isExpanded = expandedId === item.id;
            const hasSourceUrl = Boolean(item.source_url && /^https?:\/\//i.test(item.source_url));
            return (
              <article
                key={item.id}
                data-testid="wire-item-card"
                className="p-3 hover:bg-[#181B20]/60 transition-colors"
              >
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span
                      className={`px-1.5 py-0.5 text-[9px] font-mono-num font-bold uppercase border rounded-sm ${badgeTone(
                        item.category,
                      )}`}
                    >
                      {item.priority_badge}
                    </span>
                    {item.related_teams.slice(0, 3).map((t) => (
                      <span
                        key={t}
                        className="px-1 py-0.5 text-[9px] font-mono-num uppercase bg-[#181B20] border border-[#23272F] text-[#9BA3B0] rounded-sm"
                      >
                        {t}
                      </span>
                    ))}
                  </div>
                  <span className="text-[10px] font-mono-num tabular text-[#636B78] shrink-0">
                    {formatRelTime(item.published_at, nowMs)}
                  </span>
                </div>

                <h3 className="text-xs font-semibold text-[#F3F5F8] leading-snug mb-1">
                  {hasSourceUrl ? (
                    <a
                      href={item.source_url!}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="hover:text-[#3B82F6] transition-colors"
                    >
                      {item.headline_vi}
                    </a>
                  ) : (
                    item.headline_vi
                  )}
                </h3>
                <p className="text-[11px] text-[#9BA3B0] leading-relaxed mb-2">
                  {item.summary_vi}
                </p>

                <div className="flex items-center justify-between gap-2 text-[10px] font-mono-num">
                  <span className="text-[#636B78] truncate">
                    SRC: <span className="text-[#9BA3B0]">{item.primary_source}</span>
                  </span>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {hasSourceUrl && (
                      <a
                        href={item.source_url!}
                        target="_blank"
                        rel="noopener noreferrer"
                        data-testid="wire-source-link"
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 border border-[#3B82F6]/40 bg-[#3B82F6]/10 text-[#3B82F6] hover:bg-[#3B82F6]/20 hover:text-[#F3F5F8] rounded-sm shrink-0"
                      >
                        <span>Bài gốc</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => setExpandedId(isExpanded ? null : item.id)}
                      className={`px-1.5 py-0.5 border rounded-sm cursor-pointer ${
                        item.corroborating_count > 1
                          ? "border-[#22C55E]/40 text-[#22C55E] bg-[#22C55E]/10"
                          : "border-[#23272F] text-[#636B78]"
                      }`}
                    >
                      {item.corroborating_count}{" "}
                      {item.corroborating_count === 1 ? "SOURCE" : "SOURCES"}
                    </button>
                  </div>
                </div>

                {isExpanded && item.corroborating_sources.length > 0 && (
                  <div className="mt-2 pt-1.5 border-t border-[#23272F]/60 text-[10px] font-mono-num text-[#9BA3B0]">
                    CORROBORATED BY: {item.corroborating_sources.join(" / ")}
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>
    </aside>
  );
}
