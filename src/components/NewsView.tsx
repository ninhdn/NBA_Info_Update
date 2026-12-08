"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ExternalLink, LayoutGrid, List, RefreshCw, RotateCcw, Search, X } from "lucide-react";
import { SystemBar } from "@/components/SystemBar";
import { NBA_TEAMS } from "@/lib/data/nba-teams";
import { useLiveStream } from "@/lib/realtime/useLiveStream";
import type { ProviderMode, ScheduleMode, WireCategory, WireItem } from "@/lib/types";

interface NewsViewProps {
  initialItems: WireItem[];
  initialLatencyMs: number;
  initialSchedulerMode: ScheduleMode;
  initialProvider: ProviderMode;
  initialNowMs: number;
}

type LayoutMode = "grid" | "list";
type TimeframeFilter = "ALL" | "24H" | "7D";
type SortOption = "newest" | "sources";

const LAYOUT_STORAGE_KEY = "courtwire_news_layout_v1";

function subscribeLayout(onStoreChange: () => void): () => void {
  const handler = () => onStoreChange();
  window.addEventListener("storage", handler);
  window.addEventListener("courtwire_news_layout_change", handler);
  return () => {
    window.removeEventListener("storage", handler);
    window.removeEventListener("courtwire_news_layout_change", handler);
  };
}

function getLayoutSnapshot(): LayoutMode {
  try {
    return window.localStorage.getItem(LAYOUT_STORAGE_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function getLayoutServer(): LayoutMode {
  return "grid";
}

function persistLayout(mode: LayoutMode): void {
  try {
    window.localStorage.setItem(LAYOUT_STORAGE_KEY, mode);
    window.dispatchEvent(new Event("courtwire_news_layout_change"));
  } catch {
    // Ignore storage errors in restricted environments
  }
}

const CATEGORIES: Array<{ id: WireCategory | "ALL"; label: string }> = [
  { id: "ALL", label: "ALL" },
  { id: "TRADE", label: "TRADE" },
  { id: "SIGNING", label: "SIGN" },
  { id: "WAIVER", label: "WAIVE" },
  { id: "INJURY", label: "INJ" },
  { id: "SIDELINE", label: "WIRE" },
];

const TIMEFRAMES: Array<{ id: TimeframeFilter; label: string }> = [
  { id: "ALL", label: "ALL TIME" },
  { id: "24H", label: "24H" },
  { id: "7D", label: "7D" },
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

export function NewsView({
  initialItems,
  initialLatencyMs,
  initialSchedulerMode,
  initialProvider,
  initialNowMs,
}: NewsViewProps) {
  const [items, setItems] = useState<WireItem[]>(initialItems);
  const [category, setCategory] = useState<WireCategory | "ALL">("ALL");
  const [teamFilter, setTeamFilter] = useState<string>("ALL");
  const [sourceFilter, setSourceFilter] = useState<string>("ALL");
  const [timeframe, setTimeframe] = useState<TimeframeFilter>("ALL");
  const [verifiedOnly, setVerifiedOnly] = useState<boolean>(false);
  const [sortBy, setSortBy] = useState<SortOption>("newest");
  const [search, setSearch] = useState<string>("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [liveEnabled, setLiveEnabled] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(initialNowMs);
  const [flashTokens, setFlashTokens] = useState<Record<string, number>>({});

  const layout = useSyncExternalStore(subscribeLayout, getLayoutSnapshot, getLayoutServer);

  useEffect(() => {
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 30_000);
    return () => clearInterval(id);
  }, []);

  const handleWireItem = useCallback((incoming: WireItem) => {
    setItems((prev) => {
      const idx = prev.findIndex(
        (p) => p.id === incoming.id || p.semantic_hash === incoming.semantic_hash,
      );
      if (idx >= 0) {
        const copy = [...prev];
        copy[idx] = incoming;
        return copy;
      }
      return [incoming, ...prev].slice(0, 100);
    });
    setFlashTokens((toks) => ({
      ...toks,
      [incoming.id]: (toks[incoming.id] ?? 0) + 1,
    }));
  }, []);

  const stream = useLiveStream(
    liveEnabled,
    {
      onWireItem: handleWireItem,
    },
    { scope: "wire" },
  );

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/wire?limit=100");
      if (!res.ok) return;
      const data = (await res.json()) as { items?: WireItem[] };
      if (Array.isArray(data.items)) {
        setItems(data.items);
        setNowMs(Date.now());
      }
    } catch {
      // Ignore transient refresh failure
    } finally {
      setRefreshing(false);
    }
  };

  const sources = useMemo(() => {
    const set = new Set<string>();
    for (const item of items) {
      if (item.primary_source) set.add(item.primary_source);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [items]);

  const categoryCounts = useMemo(() => {
    const counts: Record<WireCategory | "ALL", number> = {
      ALL: items.length,
      TRADE: 0,
      SIGNING: 0,
      WAIVER: 0,
      INJURY: 0,
      SIDELINE: 0,
    };
    for (const item of items) {
      counts[item.category] = (counts[item.category] ?? 0) + 1;
    }
    return counts;
  }, [items]);

  const kpis = useMemo(() => {
    return {
      trade: categoryCounts.TRADE,
      roster: categoryCounts.SIGNING + categoryCounts.WAIVER,
      injury: categoryCounts.INJURY,
      corroborated: items.filter((i) => i.corroborating_count >= 2).length,
    };
  }, [categoryCounts, items]);

  const trendingTeams = useMemo(() => {
    const tally = new Map<string, number>();
    for (const item of items) {
      for (const t of item.related_teams) {
        tally.set(t, (tally.get(t) ?? 0) + 1);
      }
    }
    return Array.from(tally.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8);
  }, [items]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const cutoffMs =
      timeframe === "24H"
        ? nowMs - 24 * 3600 * 1000
        : timeframe === "7D"
          ? nowMs - 7 * 24 * 3600 * 1000
          : 0;

    const list = items.filter((item) => {
      if (category !== "ALL" && item.category !== category) return false;
      if (teamFilter !== "ALL" && !item.related_teams.includes(teamFilter)) return false;
      if (sourceFilter !== "ALL" && item.primary_source !== sourceFilter) return false;
      if (verifiedOnly && item.corroborating_count < 2) return false;
      if (cutoffMs > 0) {
        const pubMs = Date.parse(item.published_at);
        if (!Number.isNaN(pubMs) && pubMs < cutoffMs) return false;
      }
      if (!q) return true;
      return (
        item.headline_vi.toLowerCase().includes(q) ||
        item.summary_vi.toLowerCase().includes(q) ||
        item.primary_source.toLowerCase().includes(q) ||
        item.priority_badge.toLowerCase().includes(q) ||
        item.corroborating_sources.some((s) => s.toLowerCase().includes(q)) ||
        item.related_teams.some((t) => t.toLowerCase().includes(q))
      );
    });

    if (sortBy === "sources") {
      return [...list].sort(
        (a, b) =>
          b.corroborating_count - a.corroborating_count ||
          Date.parse(b.published_at) - Date.parse(a.published_at),
      );
    }

    return [...list].sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at));
  }, [items, category, teamFilter, sourceFilter, timeframe, verifiedOnly, sortBy, search, nowMs]);

  const hasActiveFilters =
    category !== "ALL" ||
    teamFilter !== "ALL" ||
    sourceFilter !== "ALL" ||
    timeframe !== "ALL" ||
    verifiedOnly ||
    sortBy !== "newest" ||
    search.trim() !== "";

  const resetFilters = () => {
    setCategory("ALL");
    setTeamFilter("ALL");
    setSourceFilter("ALL");
    setTimeframe("ALL");
    setVerifiedOnly(false);
    setSortBy("newest");
    setSearch("");
  };

  return (
    <div className="min-h-screen flex flex-col bg-[#090A0C]">
      <SystemBar
        connected={stream.connected}
        liveEnabled={liveEnabled}
        onToggleLive={() => setLiveEnabled((v) => !v)}
        latencyMs={stream.lastEventAt ? stream.latencyMs : initialLatencyMs}
        schedulerMode={stream.lastEventAt ? stream.schedulerMode : initialSchedulerMode}
        activeProvider={stream.lastEventAt ? stream.activeProvider : initialProvider}
      />

      <main className="flex-1 w-full max-w-[1600px] mx-auto px-3 lg:px-4 py-4 space-y-4">
        {/* Header & KPI Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#23272F] pb-3">
          <div className="min-w-0">
            <h1 className="font-display font-extrabold text-xl tracking-tight text-[#F3F5F8]">
              NBA INSIDER WIRE &amp; NEWS DESK
            </h1>
            <p className="text-xs text-[#9BA3B0]">
              Corroborated transactions, trade intel, late scratches, and beat writer feeds ({items.length} tracked items).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono-num tabular">
            <span className="px-2 py-1 bg-[#111317] border border-[#23272F] rounded-sm text-[#3B82F6]">
              TRADE: {kpis.trade}
            </span>
            <span className="px-2 py-1 bg-[#111317] border border-[#23272F] rounded-sm text-[#22C55E]">
              SIGN/WAIVE: {kpis.roster}
            </span>
            <span className="px-2 py-1 bg-[#111317] border border-[#23272F] rounded-sm text-[#EF4444]">
              INJURY: {kpis.injury}
            </span>
            <span className="px-2 py-1 bg-[#111317] border border-[#23272F] rounded-sm text-[#F59E0B]">
              2+ SOURCES: {kpis.corroborated}
            </span>
            <button
              type="button"
              onClick={handleRefresh}
              disabled={refreshing}
              data-testid="news-refresh-btn"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-[#181B20] border border-[#323844] text-[#F3F5F8] hover:border-[#3B82F6] rounded-sm cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? "animate-spin" : ""}`} />
              <span>REFRESH</span>
            </button>
          </div>
        </div>

        {/* Customizable Filter & Preference Toolbar */}
        <section
          aria-label="News filters and preferences"
          className="bg-[#111317] border border-[#23272F] rounded-sm p-3 space-y-2.5"
        >
          {/* Row 1: Search + Team + Source + Sort */}
          <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center">
            <div className="md:col-span-4 relative min-w-0">
              <Search className="w-3.5 h-3.5 text-[#636B78] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter player, team (LAL, BOS), source, keyword..."
                data-testid="wire-search-input"
                className="w-full bg-[#090A0C] border border-[#23272F] focus:border-[#3B82F6] outline-none rounded-sm pl-8 pr-7 py-1.5 text-xs text-[#F3F5F8] placeholder:text-[#636B78]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="Clear search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[#636B78] hover:text-[#F3F5F8] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="md:col-span-3 min-w-0">
              <select
                aria-label="Filter by NBA team"
                value={teamFilter}
                onChange={(e) => setTeamFilter(e.target.value)}
                data-testid="news-team-select"
                className="w-full bg-[#090A0C] border border-[#23272F] focus:border-[#3B82F6] outline-none rounded-sm px-2.5 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
              >
                <option value="ALL">ALL TEAMS (30)</option>
                {NBA_TEAMS.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id} — {t.full_name}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-3 min-w-0">
              <select
                aria-label="Filter by news source"
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                data-testid="news-source-select"
                className="w-full bg-[#090A0C] border border-[#23272F] focus:border-[#3B82F6] outline-none rounded-sm px-2.5 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
              >
                <option value="ALL">ALL SOURCES ({sources.length})</option>
                {sources.map((src) => (
                  <option key={src} value={src}>
                    {src}
                  </option>
                ))}
              </select>
            </div>

            <div className="md:col-span-2 min-w-0">
              <select
                aria-label="Sort wire items"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortOption)}
                data-testid="news-sort-select"
                className="w-full bg-[#090A0C] border border-[#23272F] focus:border-[#3B82F6] outline-none rounded-sm px-2.5 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
              >
                <option value="newest">SORT: NEWEST</option>
                <option value="sources">SORT: MOST SOURCES</option>
              </select>
            </div>
          </div>

          {/* Row 2: Categories + Timeframe + Multi-source + Layout */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#23272F]/60">
            <div className="flex items-center gap-1 overflow-x-auto cw-scroll max-w-full pb-0.5">
              {CATEGORIES.map((c) => {
                const active = category === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setCategory(c.id)}
                    data-testid={`wire-filter-${c.id}`}
                    className={`px-2 py-1 text-[10px] font-mono-num tabular uppercase border rounded-sm cursor-pointer transition-colors shrink-0 ${
                      active
                        ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                        : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                    }`}
                  >
                    {c.label} ({categoryCounts[c.id] ?? 0})
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <div className="flex items-center gap-1">
                {TIMEFRAMES.map((tf) => (
                  <button
                    key={tf.id}
                    type="button"
                    onClick={() => setTimeframe(tf.id)}
                    data-testid={`news-timeframe-${tf.id}`}
                    className={`px-2 py-1 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer transition-colors ${
                      timeframe === tf.id
                        ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                        : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                    }`}
                  >
                    {tf.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => setVerifiedOnly((v) => !v)}
                data-testid="news-verified-toggle"
                className={`px-2 py-1 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer transition-colors ${
                  verifiedOnly
                    ? "border-[#22C55E] bg-[#22C55E]/15 text-[#22C55E]"
                    : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                }`}
              >
                2+ SOURCES
              </button>

              <div className="flex items-center border border-[#23272F] rounded-sm overflow-hidden">
                <button
                  type="button"
                  onClick={() => persistLayout("grid")}
                  data-testid="news-layout-grid"
                  aria-label="Grid layout"
                  className={`inline-flex items-center gap-1 px-2 py-1 text-[10px] font-mono-num uppercase cursor-pointer transition-colors ${
                    layout === "grid"
                      ? "bg-[#3B82F6]/20 text-[#F3F5F8]"
                      : "bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                  }`}
                >
                  <LayoutGrid className="w-3 h-3" />
                  <span>GRID</span>
                </button>
                <button
                  type="button"
                  onClick={() => persistLayout("list")}
                  data-testid="news-layout-list"
                  aria-label="List layout"
                  className={`inline-flex items-center gap-1 px-2 py-1 text-[10px] font-mono-num uppercase border-l border-[#23272F] cursor-pointer transition-colors ${
                    layout === "list"
                      ? "bg-[#3B82F6]/20 text-[#F3F5F8]"
                      : "bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                  }`}
                >
                  <List className="w-3 h-3" />
                  <span>LIST</span>
                </button>
              </div>
            </div>
          </div>

          {/* Row 3: Trending Teams + Counter + Reset */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#23272F]/60">
            <div className="flex items-center gap-1 overflow-x-auto cw-scroll max-w-full">
              <span className="text-[10px] font-mono-num uppercase text-[#636B78] shrink-0 mr-1">
                TRENDING:
              </span>
              {trendingTeams.map(([code, count]) => {
                const active = teamFilter === code;
                return (
                  <button
                    key={code}
                    type="button"
                    onClick={() => setTeamFilter(active ? "ALL" : code)}
                    data-testid={`news-trending-${code}`}
                    className={`px-1.5 py-0.5 text-[10px] font-mono-num tabular uppercase border rounded-sm cursor-pointer shrink-0 transition-colors ${
                      active
                        ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                        : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                    }`}
                  >
                    {code} ({count})
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span className="text-[10px] font-mono-num tabular text-[#636B78]">
                SHOWING {filtered.length} OF {items.length} ITEMS
              </span>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={resetFilters}
                  data-testid="news-reset-filters"
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-mono-num uppercase border border-[#323844] bg-[#181B20] text-[#F3F5F8] hover:border-[#3B82F6] rounded-sm cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>RESET</span>
                </button>
              )}
            </div>
          </div>
        </section>

        {/* Feed Container */}
        <section aria-label="NBA Insider Wire" data-testid="insider-wire-panel">
          {filtered.length === 0 ? (
            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-8 text-center space-y-3">
              <p className="text-xs font-mono-num text-[#636B78]">
                NO WIRE ITEMS MATCH CURRENT FILTERS
              </p>
              {hasActiveFilters && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-[11px] font-mono-num uppercase border border-[#323844] bg-[#181B20] text-[#F3F5F8] hover:border-[#3B82F6] rounded-sm cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>RESET FILTERS</span>
                </button>
              )}
            </div>
          ) : (
            <div
              className={
                layout === "grid"
                  ? "grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3"
                  : "bg-[#111317] border border-[#23272F] rounded-sm divide-y divide-[#23272F]"
              }
            >
              {filtered.map((item) => {
                const isExpanded = expandedId === item.id;
                const hasSourceUrl = Boolean(item.source_url && /^https?:\/\//i.test(item.source_url));
                const flashCount = flashTokens[item.id] ?? 0;

                return (
                  <article
                    key={`${item.id}-${flashCount}`}
                    data-testid="wire-item-card"
                    className={`min-w-0 flex flex-col justify-between transition-colors ${
                      layout === "grid"
                        ? "bg-[#111317] border border-[#23272F] rounded-sm p-3.5 hover:border-[#323844]"
                        : "p-3.5 hover:bg-[#181B20]/60"
                    } ${flashCount > 0 ? "flash-update" : ""}`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center justify-between gap-2 mb-2">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <span
                            className={`px-1.5 py-0.5 text-[9px] font-mono-num font-bold uppercase border rounded-sm ${badgeTone(
                              item.category,
                            )}`}
                          >
                            {item.priority_badge}
                          </span>
                          {item.related_teams.slice(0, 4).map((t) => {
                            const selected = teamFilter === t;
                            return (
                              <button
                                key={t}
                                type="button"
                                onClick={() => setTeamFilter(selected ? "ALL" : t)}
                                className={`px-1.5 py-0.5 text-[9px] font-mono-num uppercase border rounded-sm cursor-pointer transition-colors ${
                                  selected
                                    ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                                    : "bg-[#181B20] border-[#23272F] text-[#9BA3B0] hover:text-[#F3F5F8]"
                                }`}
                              >
                                {t}
                              </button>
                            );
                          })}
                        </div>
                        <span className="text-[10px] font-mono-num tabular text-[#636B78] shrink-0">
                          {formatRelTime(item.published_at, nowMs)}
                        </span>
                      </div>

                      <h3 className="text-sm font-semibold text-[#F3F5F8] leading-snug mb-1.5 break-words">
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
                      <p className="text-xs text-[#9BA3B0] leading-relaxed mb-3 break-words">
                        {item.summary_vi}
                      </p>
                    </div>

                    <div className="min-w-0">
                      <div className="flex items-center justify-between gap-2 text-[10px] font-mono-num pt-2 border-t border-[#23272F]/60">
                        <span className="text-[#636B78] truncate min-w-0">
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
                        <div className="mt-2 pt-1.5 border-t border-[#23272F]/60 text-[10px] font-mono-num text-[#9BA3B0] break-words">
                          CORROBORATED BY: {item.corroborating_sources.join(" / ")}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
