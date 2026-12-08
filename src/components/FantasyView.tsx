"use client";

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Calendar,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Search,
  Star,
  TrendingUp,
  Trophy,
} from "lucide-react";
import { SystemBar } from "@/components/SystemBar";
import { NBA_TEAMS } from "@/lib/data/nba-teams";
import {
  computeDoubleTriple,
  computeEspnFpts,
  computeSleeperFpts,
  computeYahooFpts,
  normalizePlayerKeyName,
  parseMinutesToDecimal,
} from "@/lib/fantasy/scoring";
import { useLiveStream } from "@/lib/realtime/useLiveStream";
import type {
  BoxScoreRow,
  FantasyFormat,
  FantasyPlayerRoundSummary,
  FantasyRoundPayload,
  FantasyScope,
  FantasySeasonPayload,
  FantasySeasonPlayerSummary,
  ProviderMode,
  ScheduleMode,
} from "@/lib/types";

interface FantasyViewProps {
  initialData: FantasyRoundPayload;
  initialSeasonData: FantasySeasonPayload;
  initialLatencyMs: number;
  initialSchedulerMode: ScheduleMode;
  initialProvider: ProviderMode;
}

type SortKey =
  | "fpts"
  | "fpg"
  | "fpm"
  | "nine_cat"
  | "pts"
  | "reb"
  | "ast"
  | "stl"
  | "blk"
  | "fg3m";

type SeasonSortKey =
  | "fpg"
  | "fpts"
  | "fpm"
  | "nine_cat"
  | "ppg"
  | "rpg"
  | "apg"
  | "spg"
  | "bpg"
  | "fg3pg"
  | "gp";

const LINEUP_STORAGE_KEY = "courtwire_fantasy_lineup_v1";
const SCOPE_STORAGE_KEY = "courtwire_fantasy_scope_v1";
const EMPTY_LINEUP: string[] = [];

function subscribeLineup(onStoreChange: () => void): () => void {
  const handler = () => onStoreChange();
  window.addEventListener("storage", handler);
  window.addEventListener("courtwire_fantasy_lineup_change", handler);
  return () => {
    window.removeEventListener("storage", handler);
    window.removeEventListener("courtwire_fantasy_lineup_change", handler);
  };
}

function getLineupSnapshotRaw(): string {
  try {
    return window.localStorage.getItem(LINEUP_STORAGE_KEY) ?? "[]";
  } catch {
    return "[]";
  }
}

function getLineupServerRaw(): string {
  return "[]";
}

function subscribeScope(onStoreChange: () => void): () => void {
  const handler = () => onStoreChange();
  window.addEventListener("storage", handler);
  window.addEventListener("courtwire_fantasy_scope_change", handler);
  return () => {
    window.removeEventListener("storage", handler);
    window.removeEventListener("courtwire_fantasy_scope_change", handler);
  };
}

function getScopeSnapshot(): FantasyScope {
  try {
    return window.localStorage.getItem(SCOPE_STORAGE_KEY) === "season" ? "season" : "round";
  } catch {
    return "round";
  }
}

function getScopeServer(): FantasyScope {
  return "round";
}

function formatShortDay(ymd: string): string {
  const parts = ymd.split("-");
  if (parts.length !== 3) return ymd;
  const dt = new Date(`${ymd}T12:00:00Z`);
  const days = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
  return `${days[dt.getUTCDay()] ?? ""} ${parts[2]}/${parts[1]}`;
}

type ScoreLike = Pick<
  FantasyPlayerRoundSummary,
  "fpts_yahoo" | "fpts_espn" | "fpts_sleeper" | "fpg_yahoo" | "fpg_espn" | "fpg_sleeper" | "fpm_yahoo" | "fpm_espn" | "fpm_sleeper"
>;

function getFptsByFormat(p: ScoreLike, fmt: FantasyFormat): number {
  if (fmt === "espn") return p.fpts_espn;
  if (fmt === "sleeper") return p.fpts_sleeper;
  return p.fpts_yahoo;
}

function getFpgByFormat(p: ScoreLike, fmt: FantasyFormat): number {
  if (fmt === "espn") return p.fpg_espn;
  if (fmt === "sleeper") return p.fpg_sleeper;
  return p.fpg_yahoo;
}

function getFpmByFormat(p: ScoreLike, fmt: FantasyFormat): number {
  if (fmt === "espn") return p.fpm_espn;
  if (fmt === "sleeper") return p.fpm_sleeper;
  return p.fpm_yahoo;
}

function zTone(val: number): string {
  if (val >= 1.0) return "text-[#22C55E] border-[#22C55E]/40 bg-[#22C55E]/10";
  if (val >= 0.25) return "text-[#3B82F6] border-[#3B82F6]/40 bg-[#3B82F6]/10";
  if (val <= -0.5) return "text-[#EF4444] border-[#EF4444]/40 bg-[#EF4444]/10";
  return "text-[#9BA3B0] border-[#23272F] bg-[#181B20]";
}

export function FantasyView({
  initialData,
  initialSeasonData,
  initialLatencyMs,
  initialSchedulerMode,
  initialProvider,
}: FantasyViewProps) {
  const scope = useSyncExternalStore(subscribeScope, getScopeSnapshot, getScopeServer);
  const setScope = useCallback((next: FantasyScope) => {
    try {
      window.localStorage.setItem(SCOPE_STORAGE_KEY, next);
      window.dispatchEvent(new Event("courtwire_fantasy_scope_change"));
    } catch {
      // Ignore storage error
    }
  }, []);

  const [roundOffset, setRoundOffset] = useState<-1 | 0 | 1>(0);
  const [dayFilter, setDayFilter] = useState<string | null>(null);
  const [payload, setPayload] = useState<FantasyRoundPayload>(initialData);
  const [seasonPayload, setSeasonPayload] = useState<FantasySeasonPayload>(initialSeasonData);
  const [loading, setLoading] = useState(false);

  const [format, setFormat] = useState<FantasyFormat>("yahoo");
  const [subTab, setSubTab] = useState<"leaderboard" | "schedule">("leaderboard");
  const [sortBy, setSortBy] = useState<SortKey>("fpts");
  const [seasonSort, setSeasonSort] = useState<SeasonSortKey>("fpg");
  const [seasonMinGp, setSeasonMinGp] = useState<0 | 5 | 10 | 15>(0);

  const [search, setSearch] = useState("");
  const [teamFilter, setTeamFilter] = useState("ALL");
  const [posFilter, setPosFilter] = useState<"ALL" | "G" | "F" | "C">("ALL");
  const [excludeOut, setExcludeOut] = useState(false);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);

  const lineupJson = useSyncExternalStore(
    subscribeLineup,
    getLineupSnapshotRaw,
    getLineupServerRaw,
  );
  const lineupKeys = useMemo<string[]>(() => {
    try {
      const parsed = JSON.parse(lineupJson);
      return Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === "string").slice(0, 13)
        : EMPTY_LINEUP;
    } catch {
      return EMPTY_LINEUP;
    }
  }, [lineupJson]);

  const setLineupKeys = useCallback((updater: string[] | ((prev: string[]) => string[])) => {
    let prevArr: string[] = [];
    try {
      const parsed = JSON.parse(getLineupSnapshotRaw());
      if (Array.isArray(parsed)) {
        prevArr = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      prevArr = [];
    }
    const next = (typeof updater === "function" ? updater(prevArr) : updater).slice(0, 13);
    try {
      window.localStorage.setItem(LINEUP_STORAGE_KEY, JSON.stringify(next));
      window.dispatchEvent(new Event("courtwire_fantasy_lineup_change"));
    } catch {
      // Ignore storage error
    }
  }, []);

  const [liveEnabled, setLiveEnabled] = useState(true);
  const [replayBusy, setReplayBusy] = useState(false);
  const [flashTokens, setFlashTokens] = useState<Record<string, number>>({});

  const roundOffsetRef = useRef(roundOffset);
  useEffect(() => {
    roundOffsetRef.current = roundOffset;
  }, [roundOffset]);

  const loadRound = async (nextOffset: -1 | 0 | 1, nextDay: string | null, force = false) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ scope: "round", roundOffset: String(nextOffset) });
      if (nextDay) params.set("day", nextDay);
      if (force) params.set("refresh", "1");
      const res = await fetch(`/api/fantasy?${params.toString()}`);
      if (res.ok) {
        const data = (await res.json()) as FantasyRoundPayload;
        setPayload(data);
        setRoundOffset(nextOffset);
        setDayFilter(nextDay);
        setExpandedKey(null);
      }
    } finally {
      setLoading(false);
    }
  };

  const loadSeason = async (force = false) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ scope: "season" });
      if (force) params.set("refresh", "1");
      const res = await fetch(`/api/fantasy?${params.toString()}`);
      if (res.ok) {
        const data = (await res.json()) as FantasySeasonPayload;
        setSeasonPayload(data);
        setExpandedKey(null);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleBoxScoreUpdate = useCallback((gameId: string, rows: BoxScoreRow[]) => {
    if (roundOffsetRef.current !== 0 || rows.length === 0) return;

    const changedKeys: string[] = [];
    const rowByTeamName = new Map<string, BoxScoreRow>();
    for (const r of rows) {
      if (r.dnp_reason || !r.player_name) continue;
      rowByTeamName.set(`${r.team_id}:${normalizePlayerKeyName(r.player_name)}`, r);
      rowByTeamName.set(normalizePlayerKeyName(r.player_name), r);
    }

    setPayload((prev) => {
      let anyUpdated = false;
      const matchingRoundGame =
        prev.team_schedule
          .flatMap((s) => s.games)
          .find((g) => g.game_id === gameId || g.game_id === `espn_${gameId}`) ?? null;
      const targetGameId = matchingRoundGame?.game_id ?? gameId;

      const updatedPlayers = prev.players.map((p) => {
        const norm = normalizePlayerKeyName(p.player_name);
        const liveRow = rowByTeamName.get(`${p.team_id}:${norm}`) ?? rowByTeamName.get(norm);
        if (!liveRow) return p;

        const decMin = parseMinutesToDecimal(liveRow.minutes);
        if (decMin <= 0 && liveRow.pts === 0 && liveRow.fga === 0) return p;

        const statLine = {
          pts: liveRow.pts,
          reb: liveRow.reb,
          ast: liveRow.ast,
          stl: liveRow.stl,
          blk: liveRow.blk,
          tov: liveRow.tov,
          fgm: liveRow.fgm,
          fga: liveRow.fga,
          fg3m: liveRow.fg3m,
          ftm: liveRow.ftm,
          fta: liveRow.fta,
        };
        const { dd, td } = computeDoubleTriple(statLine);
        const fy = computeYahooFpts(statLine);
        const fe = computeEspnFpts(statLine);
        const fs = computeSleeperFpts(statLine, dd, td);

        const existingIdx = p.game_logs.findIndex(
          (gl) => gl.game_id === targetGameId || gl.game_id === liveRow.game_id,
        );
        const baseOpp =
          existingIdx >= 0 ? p.game_logs[existingIdx].opponent_id : p.game_logs[0]?.opponent_id ?? "NBA";
        const baseDate =
          existingIdx >= 0 ? p.game_logs[existingIdx].game_date : prev.round.end_date;

        const nextLog = {
          game_id: targetGameId,
          game_date: baseDate,
          opponent_id: baseOpp,
          minutes: liveRow.minutes,
          pts: liveRow.pts,
          reb: liveRow.reb,
          ast: liveRow.ast,
          stl: liveRow.stl,
          blk: liveRow.blk,
          tov: liveRow.tov,
          fg3m: liveRow.fg3m,
          fgm: liveRow.fgm,
          fga: liveRow.fga,
          ftm: liveRow.ftm,
          fta: liveRow.fta,
          fpts_yahoo: fy,
          fpts_espn: fe,
          fpts_sleeper: fs,
        };

        const nextLogs =
          existingIdx >= 0
            ? p.game_logs.map((gl, idx) => (idx === existingIdx ? nextLog : gl))
            : [...p.game_logs, nextLog];

        const prevYahoo = p.fpts_yahoo;
        const gp = nextLogs.length;
        const totMin = Number(
          nextLogs.reduce((s, l) => s + parseMinutesToDecimal(l.minutes), 0).toFixed(1),
        );
        const pts = nextLogs.reduce((s, l) => s + l.pts, 0);
        const reb = nextLogs.reduce((s, l) => s + l.reb, 0);
        const ast = nextLogs.reduce((s, l) => s + l.ast, 0);
        const stl = nextLogs.reduce((s, l) => s + l.stl, 0);
        const blk = nextLogs.reduce((s, l) => s + l.blk, 0);
        const tov = nextLogs.reduce((s, l) => s + l.tov, 0);
        const fg3m = nextLogs.reduce((s, l) => s + l.fg3m, 0);
        const fgm = nextLogs.reduce((s, l) => s + l.fgm, 0);
        const fga = nextLogs.reduce((s, l) => s + l.fga, 0);
        const ftm = nextLogs.reduce((s, l) => s + l.ftm, 0);
        const fta = nextLogs.reduce((s, l) => s + l.fta, 0);
        const totalY = Number(nextLogs.reduce((s, l) => s + l.fpts_yahoo, 0).toFixed(1));
        const totalE = Number(nextLogs.reduce((s, l) => s + l.fpts_espn, 0).toFixed(1));
        const totalS = Number(nextLogs.reduce((s, l) => s + l.fpts_sleeper, 0).toFixed(1));

        if (totalY !== prevYahoo || !p.is_live_game) {
          anyUpdated = true;
          changedKeys.push(p.player_key);
        }

        return {
          ...p,
          gp,
          total_min: totMin,
          avg_min: Number((totMin / gp).toFixed(1)),
          pts,
          reb,
          ast,
          stl,
          blk,
          tov,
          fg3m,
          fgm,
          fga,
          ftm,
          fta,
          fg_pct: fga > 0 ? Number(((fgm / fga) * 100).toFixed(1)) : 0,
          ft_pct: fta > 0 ? Number(((ftm / fta) * 100).toFixed(1)) : 0,
          fpts_yahoo: totalY,
          fpts_espn: totalE,
          fpts_sleeper: totalS,
          fpg_yahoo: Number((totalY / gp).toFixed(1)),
          fpg_espn: Number((totalE / gp).toFixed(1)),
          fpg_sleeper: Number((totalS / gp).toFixed(1)),
          fpm_yahoo: totMin > 0 ? Number((totalY / totMin).toFixed(2)) : 0,
          fpm_espn: totMin > 0 ? Number((totalE / totMin).toFixed(2)) : 0,
          fpm_sleeper: totMin > 0 ? Number((totalS / totMin).toFixed(2)) : 0,
          is_live_game: true,
          game_logs: nextLogs,
        };
      });

      if (!anyUpdated) return prev;
      return {
        ...prev,
        generated_at: new Date().toISOString(),
        players: updatedPlayers,
      };
    });

    if (changedKeys.length > 0) {
      setFlashTokens((prev) => {
        const next = { ...prev };
        for (const k of changedKeys) {
          next[k] = (next[k] ?? 0) + 1;
        }
        return next;
      });
    }
  }, []);

  const stream = useLiveStream(
    liveEnabled,
    {
      onBoxScoreUpdate: handleBoxScoreUpdate,
    },
    { scope: "fantasy" },
  );

  const handleToggleReplay = async () => {
    setReplayBusy(true);
    try {
      if (stream.replayActive) {
        await fetch("/api/replay/stop", { method: "POST" });
        stream.setReplayActive(false);
        await loadRound(roundOffset, dayFilter, false);
      } else {
        const res = await fetch("/api/replay/start", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (res.ok) {
          const d = (await res.json()) as { active: boolean };
          stream.setReplayActive(d.active);
        }
      }
    } finally {
      setReplayBusy(false);
    }
  };

  const togglePin = (playerKey: string) => {
    setLineupKeys((prev) => {
      if (prev.includes(playerKey)) return prev.filter((k) => k !== playerKey);
      if (prev.length >= 13) return prev;
      return [...prev, playerKey];
    });
  };

  const autoFillTop5 = () => {
    if (scope === "season") {
      const top = [...seasonPayload.players]
        .filter((p) => p.injury_status !== "OUT")
        .sort((a, b) =>
          format === "nine_cat"
            ? b.nine_cat_value - a.nine_cat_value
            : getFpgByFormat(b, format) - getFpgByFormat(a, format),
        )
        .slice(0, 5)
        .map((p) => p.player_key);
      setLineupKeys(top);
      return;
    }
    const top = [...payload.players]
      .filter((p) => p.injury_status !== "OUT")
      .sort((a, b) => getFptsByFormat(b, format) - getFptsByFormat(a, format))
      .slice(0, 5)
      .map((p) => p.player_key);
    setLineupKeys(top);
  };

  const playerMap = useMemo(
    () => new Map(payload.players.map((p) => [p.player_key, p])),
    [payload.players],
  );

  const seasonPlayerMap = useMemo(
    () => new Map(seasonPayload.players.map((p) => [p.player_key, p])),
    [seasonPayload.players],
  );

  const lineupPlayers = useMemo(
    () =>
      lineupKeys
        .map((k) => playerMap.get(k))
        .filter((p): p is FantasyPlayerRoundSummary => Boolean(p)),
    [lineupKeys, playerMap],
  );

  const seasonLineupPlayers = useMemo(
    () =>
      lineupKeys
        .map((k) => seasonPlayerMap.get(k))
        .filter((p): p is FantasySeasonPlayerSummary => Boolean(p)),
    [lineupKeys, seasonPlayerMap],
  );

  const lineupTotals = useMemo(() => {
    let fpts = 0;
    let pts = 0;
    let reb = 0;
    let ast = 0;
    let stl = 0;
    let blk = 0;
    let fg3m = 0;
    let tov = 0;
    let fgm = 0;
    let fga = 0;
    let ftm = 0;
    let fta = 0;
    let remGames = 0;
    let zSum = 0;
    for (const p of lineupPlayers) {
      fpts += getFptsByFormat(p, format);
      pts += p.pts;
      reb += p.reb;
      ast += p.ast;
      stl += p.stl;
      blk += p.blk;
      fg3m += p.fg3m;
      tov += p.tov;
      fgm += p.fgm;
      fga += p.fga;
      ftm += p.ftm;
      fta += p.fta;
      remGames += p.team_games_remaining;
      zSum += p.nine_cat_value;
    }
    return {
      fpts: Number(fpts.toFixed(1)),
      avgZ: lineupPlayers.length > 0 ? Number((zSum / lineupPlayers.length).toFixed(2)) : 0,
      pts,
      reb,
      ast,
      stl,
      blk,
      fg3m,
      tov,
      fgPct: fga > 0 ? ((fgm / fga) * 100).toFixed(1) : "0.0",
      ftPct: fta > 0 ? ((ftm / fta) * 100).toFixed(1) : "0.0",
      remGames,
    };
  }, [lineupPlayers, format]);

  const seasonLineupTotals = useMemo(() => {
    let fpgSum = 0;
    let fptsTotal = 0;
    let ppgSum = 0;
    let rpgSum = 0;
    let apgSum = 0;
    let spgSum = 0;
    let bpgSum = 0;
    let fg3pgSum = 0;
    let tpgSum = 0;
    let fgm = 0;
    let fga = 0;
    let ftm = 0;
    let fta = 0;
    let zSum = 0;
    for (const p of seasonLineupPlayers) {
      fpgSum += getFpgByFormat(p, format);
      fptsTotal += getFptsByFormat(p, format);
      ppgSum += p.ppg;
      rpgSum += p.rpg;
      apgSum += p.apg;
      spgSum += p.spg;
      bpgSum += p.bpg;
      fg3pgSum += p.fg3pg;
      tpgSum += p.tpg;
      fgm += p.fgm;
      fga += p.fga;
      ftm += p.ftm;
      fta += p.fta;
      zSum += p.nine_cat_value;
    }
    return {
      fpg: Number(fpgSum.toFixed(1)),
      fpts: Number(fptsTotal.toFixed(1)),
      avgZ: seasonLineupPlayers.length > 0 ? Number((zSum / seasonLineupPlayers.length).toFixed(2)) : 0,
      ppg: Number(ppgSum.toFixed(1)),
      rpg: Number(rpgSum.toFixed(1)),
      apg: Number(apgSum.toFixed(1)),
      spg: Number(spgSum.toFixed(1)),
      bpg: Number(bpgSum.toFixed(1)),
      fg3pg: Number(fg3pgSum.toFixed(1)),
      tpg: Number(tpgSum.toFixed(1)),
      fgPct: fga > 0 ? ((fgm / fga) * 100).toFixed(1) : "0.0",
      ftPct: fta > 0 ? ((ftm / fta) * 100).toFixed(1) : "0.0",
    };
  }, [seasonLineupPlayers, format]);

  const sortedAndFiltered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = payload.players.filter((p) => {
      if (teamFilter !== "ALL" && p.team_id !== teamFilter) return false;
      if (posFilter !== "ALL" && !p.position.toUpperCase().includes(posFilter)) return false;
      if (excludeOut && p.injury_status === "OUT") return false;
      if (!q) return true;
      return (
        p.player_name.toLowerCase().includes(q) ||
        p.team_id.toLowerCase().includes(q) ||
        p.position.toLowerCase().includes(q)
      );
    });

    return [...list].sort((a, b) => {
      switch (sortBy) {
        case "fpg":
          return getFpgByFormat(b, format) - getFpgByFormat(a, format) || b.pts - a.pts;
        case "fpm":
          return getFpmByFormat(b, format) - getFpmByFormat(a, format) || b.pts - a.pts;
        case "nine_cat":
          return b.nine_cat_value - a.nine_cat_value || b.pts - a.pts;
        case "pts":
          return b.pts - a.pts;
        case "reb":
          return b.reb - a.reb;
        case "ast":
          return b.ast - a.ast;
        case "stl":
          return b.stl - a.stl;
        case "blk":
          return b.blk - a.blk;
        case "fg3m":
          return b.fg3m - a.fg3m;
        default:
          return getFptsByFormat(b, format) - getFptsByFormat(a, format) || b.pts - a.pts;
      }
    });
  }, [payload.players, search, teamFilter, posFilter, excludeOut, sortBy, format]);

  const seasonSortedAndFiltered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = seasonPayload.players.filter((p) => {
      if (p.gp < seasonMinGp) return false;
      if (teamFilter !== "ALL" && p.team_id !== teamFilter) return false;
      if (posFilter !== "ALL" && !p.position.toUpperCase().includes(posFilter)) return false;
      if (excludeOut && p.injury_status === "OUT") return false;
      if (!q) return true;
      return (
        p.player_name.toLowerCase().includes(q) ||
        p.team_id.toLowerCase().includes(q) ||
        p.position.toLowerCase().includes(q)
      );
    });

    return [...list].sort((a, b) => {
      switch (seasonSort) {
        case "fpts":
          return getFptsByFormat(b, format) - getFptsByFormat(a, format) || b.ppg - a.ppg;
        case "fpm":
          return getFpmByFormat(b, format) - getFpmByFormat(a, format) || b.ppg - a.ppg;
        case "nine_cat":
          return b.nine_cat_value - a.nine_cat_value || b.ppg - a.ppg;
        case "ppg":
          return b.ppg - a.ppg;
        case "rpg":
          return b.rpg - a.rpg;
        case "apg":
          return b.apg - a.apg;
        case "spg":
          return b.spg - a.spg;
        case "bpg":
          return b.bpg - a.bpg;
        case "fg3pg":
          return b.fg3pg - a.fg3pg;
        case "gp":
          return b.gp - a.gp || getFpgByFormat(b, format) - getFpgByFormat(a, format);
        default:
          return getFpgByFormat(b, format) - getFpgByFormat(a, format) || b.ppg - a.ppg;
      }
    });
  }, [seasonPayload.players, seasonMinGp, search, teamFilter, posFilter, excludeOut, seasonSort, format]);

  const topPerformer = useMemo(() => {
    if (payload.players.length === 0) return null;
    return [...payload.players].sort(
      (a, b) => getFptsByFormat(b, format) - getFptsByFormat(a, format),
    )[0];
  }, [payload.players, format]);

  const topSeasonPerformer = useMemo(() => {
    if (seasonPayload.players.length === 0) return null;
    return [...seasonPayload.players].sort((a, b) =>
      format === "nine_cat"
        ? b.nine_cat_value - a.nine_cat_value
        : getFpgByFormat(b, format) - getFpgByFormat(a, format),
    )[0];
  }, [seasonPayload.players, format]);

  const seasonTeamsCount = useMemo(
    () => new Set(seasonPayload.players.map((p) => p.team_id)).size,
    [seasonPayload.players],
  );

  const highVolumeTeamsCount = useMemo(
    () => payload.team_schedule.filter((t) => t.total >= 4).length,
    [payload.team_schedule],
  );

  const streamers = useMemo(() => {
    return [...payload.players]
      .filter((p) => p.injury_status !== "OUT" && p.team_games_remaining >= 2 && p.gp >= 1)
      .sort(
        (a, b) =>
          b.team_games_remaining * getFpgByFormat(b, format) -
            a.team_games_remaining * getFpgByFormat(a, format) ||
          getFpgByFormat(b, format) - getFpgByFormat(a, format),
      )
      .slice(0, 15);
  }, [payload.players, format]);

  const roundTabs: Array<{ offset: -1 | 0 | 1; label: string }> = [
    { offset: -1, label: `VÒNG TRƯỚC (W${payload.round.round_number - roundOffset - 1})` },
    { offset: 0, label: `VÒNG HIỆN TẠI (W${payload.round.round_number - roundOffset} LIVE)` },
    { offset: 1, label: `LỊCH VÒNG SAU (W${payload.round.round_number - roundOffset + 1})` },
  ];

  return (
    <div className="min-h-screen flex flex-col bg-[#090A0C]">
      <SystemBar
        connected={stream.connected}
        liveEnabled={liveEnabled}
        onToggleLive={() => setLiveEnabled((v) => !v)}
        latencyMs={stream.lastEventAt ? stream.latencyMs : initialLatencyMs}
        schedulerMode={stream.lastEventAt ? stream.schedulerMode : initialSchedulerMode}
        activeProvider={stream.lastEventAt ? stream.activeProvider : initialProvider}
        replayActive={stream.replayActive}
        onToggleReplay={handleToggleReplay}
        replayBusy={replayBusy}
      />

      <main className="flex-1 w-full max-w-[1600px] mx-auto px-3 lg:px-4 py-4 space-y-3">
        {/* Header & Mode Switcher */}
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#23272F] pb-3">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Trophy className="w-4 h-4 text-[#F59E0B]" />
              <h1 className="font-display font-extrabold text-lg sm:text-xl tracking-tight text-[#F3F5F8]">
                {scope === "season"
                  ? `NBA FANTASY SEASON AVERAGES — MÙA ${seasonPayload.season}`
                  : `NBA FANTASY LIVE ROUND TERMINAL — ${payload.round.label.toUpperCase()}`}
              </h1>
            </div>
            <p className="text-xs text-[#9BA3B0]">
              {scope === "season"
                ? "Thống kê trung bình mùa giải 2026-27 của toàn bộ cầu thủ NBA (bao gồm cả cầu thủ đang OUT/IR như Stephen Curry) theo Yahoo, ESPN, Sleeper & 9-Cat."
                : "Theo dõi trực tiếp điểm Fantasy từng vòng (Mon–Sun ET), FP/G, FP/M, 9-Cat Z-Score và lịch Streamer cả tuần."}
            </p>
            {/* Primary Fantasy Scope Switcher */}
            <div className="inline-flex items-center gap-1 p-1 bg-[#111317] border border-[#23272F] rounded-sm">
              <button
                type="button"
                data-testid="fantasy-scope-round"
                onClick={() => {
                  setScope("round");
                  setExpandedKey(null);
                }}
                className={`px-3 py-1 text-xs font-mono-num uppercase rounded-sm cursor-pointer transition-colors ${
                  scope === "round"
                    ? "bg-[#3B82F6] text-[#F3F5F8] font-bold"
                    : "text-[#9BA3B0] hover:text-[#F3F5F8]"
                }`}
              >
                THEO VÒNG (LIVE ROUND)
              </button>
              <button
                type="button"
                data-testid="fantasy-scope-season"
                onClick={() => {
                  setScope("season");
                  setExpandedKey(null);
                }}
                className={`px-3 py-1 text-xs font-mono-num uppercase rounded-sm cursor-pointer transition-colors ${
                  scope === "season"
                    ? "bg-[#22C55E] text-[#090A0C] font-bold"
                    : "text-[#9BA3B0] hover:text-[#F3F5F8]"
                }`}
              >
                TRUNG BÌNH MÙA ({seasonPayload.season} AVG)
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {scope === "round" ? (
              <>
                {roundTabs.map((rt) => (
                  <button
                    key={rt.offset}
                    type="button"
                    disabled={loading}
                    onClick={() => void loadRound(rt.offset, null)}
                    data-testid={`fantasy-round-${rt.offset}`}
                    className={`px-2.5 py-1 text-[11px] font-mono-num uppercase border rounded-sm cursor-pointer transition-colors ${
                      roundOffset === rt.offset
                        ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8] font-semibold"
                        : "border-[#23272F] bg-[#111317] text-[#9BA3B0] hover:text-[#F3F5F8]"
                    }`}
                  >
                    {rt.label}
                  </button>
                ))}
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void loadRound(roundOffset, dayFilter, true)}
                  data-testid="fantasy-sync-btn"
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-mono-num uppercase border border-[#22C55E]/40 bg-[#22C55E]/10 text-[#22C55E] hover:bg-[#22C55E]/20 rounded-sm cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
                  <span>{loading ? "SYNCING..." : "SYNC LIVE"}</span>
                </button>
              </>
            ) : (
              <>
                <span className="px-2.5 py-1 text-[11px] font-mono-num uppercase border border-[#23272F] bg-[#111317] text-[#9BA3B0] rounded-sm">
                  MÙA {seasonPayload.season} | {seasonPayload.total_players} CẦU THỦ ({seasonPayload.out_count} OUT)
                </span>
                <button
                  type="button"
                  disabled={loading}
                  onClick={() => void loadSeason(true)}
                  data-testid="fantasy-sync-btn"
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-mono-num uppercase border border-[#22C55E]/40 bg-[#22C55E]/10 text-[#22C55E] hover:bg-[#22C55E]/20 rounded-sm cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
                  <span>{loading ? "SYNCING..." : "SYNC MÙA GIẢI"}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* KPI Strip */}
        {scope === "round" ? (
          <section className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2.5">
              <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                TIẾN ĐỘ VÒNG ĐẤU
              </div>
              <div className="font-mono-num tabular font-bold text-base text-[#F3F5F8] mt-0.5">
                {payload.completed_games} / {payload.total_games} TRẬN
              </div>
              <div className="text-[11px] font-mono-num text-[#9BA3B0]">
                LIVE: {payload.live_games} | CÒN LẠI: {payload.remaining_games}
              </div>
            </div>

            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2.5">
              <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                TOP FANTASY VÒNG
              </div>
              <div className="font-display font-bold text-sm text-[#F3F5F8] truncate mt-0.5">
                {topPerformer ? `${topPerformer.player_name} (${topPerformer.team_id})` : "CHƯA CÓ DỮ LIỆU"}
              </div>
              <div className="text-[11px] font-mono-num tabular text-[#22C55E]">
                {topPerformer
                  ? `${format === "nine_cat" ? `${topPerformer.nine_cat_value.toFixed(2)} Z` : `${getFptsByFormat(topPerformer, format).toFixed(1)} FPTS`} (${topPerformer.gp} GP)`
                  : "Đợi tipoff vòng đấu"}
              </div>
            </div>

            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2.5">
              <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                ĐỘI LỊCH DÀY (4+ TRẬN)
              </div>
              <div className="font-mono-num tabular font-bold text-base text-[#3B82F6] mt-0.5">
                {highVolumeTeamsCount} / 30 ĐỘI
              </div>
              <div className="text-[11px] font-mono-num text-[#9BA3B0]">
                ƯU TIÊN PICK &amp; STREAMER
              </div>
            </div>

            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2.5">
              <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                MY ROUND LINEUP ({lineupPlayers.length}/13)
              </div>
              <div
                data-testid="fantasy-lineup-total"
                className="font-mono-num tabular font-bold text-base text-[#F59E0B] mt-0.5"
              >
                {format === "nine_cat"
                  ? `${lineupTotals.avgZ >= 0 ? "+" : ""}${lineupTotals.avgZ.toFixed(2)} Z`
                  : `${lineupTotals.fpts.toFixed(1)} FPTS`}
              </div>
              <div className="text-[11px] font-mono-num text-[#9BA3B0]">
                CÒN LẠI: {lineupTotals.remGames} LƯỢT TRẬN
              </div>
            </div>
          </section>
        ) : (
          <section className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2.5">
              <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                TỔNG CẦU THỦ MÙA {seasonPayload.season}
              </div>
              <div className="font-mono-num tabular font-bold text-base text-[#F3F5F8] mt-0.5">
                {seasonPayload.total_players} CẦU THỦ
              </div>
              <div className="text-[11px] font-mono-num text-[#9BA3B0]">
                KHỎE: {seasonPayload.active_healthy_count} | OUT/IR: {seasonPayload.out_count}
              </div>
            </div>

            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2.5">
              <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                TOP FP/G MÙA GIẢI
              </div>
              <div className="font-display font-bold text-sm text-[#F3F5F8] truncate mt-0.5">
                {topSeasonPerformer
                  ? `${topSeasonPerformer.player_name} (${topSeasonPerformer.team_id})`
                  : "CHƯA CÓ DỮ LIỆU"}
              </div>
              <div className="text-[11px] font-mono-num tabular text-[#22C55E]">
                {topSeasonPerformer
                  ? `${format === "nine_cat" ? `${topSeasonPerformer.nine_cat_value.toFixed(2)} Z` : `${getFpgByFormat(topSeasonPerformer, format).toFixed(1)} FP/G`} (${topSeasonPerformer.gp} GP)`
                  : "Đợi đồng bộ dữ liệu mùa"}
              </div>
            </div>

            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2.5">
              <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                ĐỘ PHỦ ĐỘI HÌNH NBA
              </div>
              <div className="font-mono-num tabular font-bold text-base text-[#3B82F6] mt-0.5">
                {seasonTeamsCount} / 30 ĐỘI
              </div>
              <div className="text-[11px] font-mono-num text-[#9BA3B0]">
                ĐẦY ĐỦ CẢ CẦU THỦ OUT / IR
              </div>
            </div>

            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2.5">
              <div className="text-[10px] font-mono-num uppercase text-[#636B78]">
                MY LINEUP TB MÙA ({seasonLineupPlayers.length}/13)
              </div>
              <div
                data-testid="fantasy-lineup-total"
                className="font-mono-num tabular font-bold text-base text-[#F59E0B] mt-0.5"
              >
                {format === "nine_cat"
                  ? `${seasonLineupTotals.avgZ >= 0 ? "+" : ""}${seasonLineupTotals.avgZ.toFixed(2)} Z`
                  : `${seasonLineupTotals.fpg.toFixed(1)} FP/G`}
              </div>
              <div className="text-[11px] font-mono-num text-[#9BA3B0]">
                TỔNG MÙA: {seasonLineupTotals.fpts.toFixed(1)} FPTS
              </div>
            </div>
          </section>
        )}

        {/* Format Switcher + Sub-View Tabs */}
        <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10px] font-mono-num uppercase text-[#636B78] mr-1">
              SCORING FORMAT:
            </span>
            {(
              [
                { id: "yahoo", label: "NBA / YAHOO" },
                { id: "espn", label: "ESPN PTS" },
                { id: "sleeper", label: "SLEEPER" },
                { id: "nine_cat", label: "9-CAT Z-SCORE" },
              ] as Array<{ id: FantasyFormat; label: string }>
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFormat(f.id)}
                data-testid={`fantasy-format-${f.id}`}
                className={`px-2 py-1 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer ${
                  format === f.id
                    ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8] font-semibold"
                    : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0] hover:text-[#F3F5F8]"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          {scope === "round" ? (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setSubTab("leaderboard")}
                data-testid="fantasy-tab-leaderboard"
                className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-mono-num uppercase border rounded-sm cursor-pointer ${
                  subTab === "leaderboard"
                    ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8] font-semibold"
                    : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0]"
                }`}
              >
                <TrendingUp className="w-3.5 h-3.5" />
                <span>BẢNG XẾP HẠNG ({sortedAndFiltered.length})</span>
              </button>
              <button
                type="button"
                onClick={() => setSubTab("schedule")}
                data-testid="fantasy-tab-schedule"
                className={`inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-mono-num uppercase border rounded-sm cursor-pointer ${
                  subTab === "schedule"
                    ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8] font-semibold"
                    : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0]"
                }`}
              >
                <Calendar className="w-3.5 h-3.5" />
                <span>LỊCH VÒNG &amp; STREAMER</span>
              </button>
            </div>
          ) : (
            <div className="text-[11px] font-mono-num uppercase text-[#22C55E]">
              HIỂN THỊ {seasonSortedAndFiltered.length} / {seasonPayload.total_players} CẦU THỦ TOÀN GIẢI
            </div>
          )}
        </div>

        {/* My Lineup Bar */}
        <section
          data-testid="fantasy-lineup-panel"
          className="bg-[#111317] border border-[#23272F] rounded-sm p-3 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Star className="w-3.5 h-3.5 text-[#F59E0B]" />
              <span className="text-xs font-semibold uppercase tracking-wider text-[#F3F5F8]">
                {scope === "season"
                  ? `ĐỘI HÌNH THEO DÕI — TB MÙA (${seasonLineupPlayers.length}/13 SLOT)`
                  : `ĐỘI HÌNH VÒNG NÀY CỦA TÔI (${lineupPlayers.length}/13 SLOT)`}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={autoFillTop5}
                className="px-2 py-0.5 text-[10px] font-mono-num uppercase border border-[#3B82F6]/40 bg-[#3B82F6]/10 text-[#3B82F6] hover:bg-[#3B82F6]/20 rounded-sm cursor-pointer"
              >
                GỢI Ý TOP 5
              </button>
              {lineupKeys.length > 0 && (
                <button
                  type="button"
                  onClick={() => setLineupKeys([])}
                  className="px-2 py-0.5 text-[10px] font-mono-num uppercase border border-[#23272F] bg-[#181B20] text-[#9BA3B0] hover:text-[#EF4444] rounded-sm cursor-pointer"
                >
                  XÓA HẾT
                </button>
              )}
            </div>
          </div>

          {scope === "round" ? (
            lineupPlayers.length === 0 ? (
              <div className="text-xs text-[#636B78] font-mono-num">
                Bấm biểu tượng ngôi sao ở bảng bên dưới để ghim tối đa 13 cầu thủ vào đội hình Fantasy của bạn và cộng dồn điểm trực tiếp theo vòng.
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-1.5">
                  {lineupPlayers.map((lp) => (
                    <button
                      key={lp.player_key}
                      type="button"
                      onClick={() => togglePin(lp.player_key)}
                      className="inline-flex items-center gap-1.5 px-2 py-1 text-xs bg-[#181B20] border border-[#23272F] hover:border-[#EF4444] rounded-sm cursor-pointer"
                    >
                      <span
                        className="w-1.5 h-3 shrink-0"
                        style={{ backgroundColor: lp.team_color }}
                      />
                      <span className="font-medium text-[#F3F5F8]">{lp.player_name}</span>
                      <span className="font-mono-num text-[11px] text-[#22C55E]">
                        {format === "nine_cat"
                          ? `${lp.nine_cat_value.toFixed(2)}Z`
                          : getFptsByFormat(lp, format).toFixed(1)}
                      </span>
                      <span className="text-[10px] text-[#636B78]">x</span>
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-3 pt-1.5 border-t border-[#23272F]/60 text-[11px] font-mono-num tabular text-[#9BA3B0]">
                  <span>PTS: <strong className="text-[#F3F5F8]">{lineupTotals.pts}</strong></span>
                  <span>REB: <strong className="text-[#F3F5F8]">{lineupTotals.reb}</strong></span>
                  <span>AST: <strong className="text-[#F3F5F8]">{lineupTotals.ast}</strong></span>
                  <span>STL: <strong className="text-[#F3F5F8]">{lineupTotals.stl}</strong></span>
                  <span>BLK: <strong className="text-[#F3F5F8]">{lineupTotals.blk}</strong></span>
                  <span>3PM: <strong className="text-[#F3F5F8]">{lineupTotals.fg3m}</strong></span>
                  <span>FG%: <strong className="text-[#F3F5F8]">{lineupTotals.fgPct}%</strong></span>
                  <span>FT%: <strong className="text-[#F3F5F8]">{lineupTotals.ftPct}%</strong></span>
                  <span>TOV: <strong className="text-[#EF4444]">{lineupTotals.tov}</strong></span>
                </div>
              </div>
            )
          ) : seasonLineupPlayers.length === 0 ? (
            <div className="text-xs text-[#636B78] font-mono-num">
              Ghim cầu thủ bằng biểu tượng ngôi sao (kể cả cầu thủ đang OUT/IR) để theo dõi tổng sản lượng trung bình mùa giải của đội hình Fantasy.
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-1.5">
                {seasonLineupPlayers.map((lp) => (
                  <button
                    key={lp.player_key}
                    type="button"
                    onClick={() => togglePin(lp.player_key)}
                    className="inline-flex items-center gap-1.5 px-2 py-1 text-xs bg-[#181B20] border border-[#23272F] hover:border-[#EF4444] rounded-sm cursor-pointer"
                  >
                    <span
                      className="w-1.5 h-3 shrink-0"
                      style={{ backgroundColor: lp.team_color }}
                    />
                    <span className="font-medium text-[#F3F5F8]">{lp.player_name}</span>
                    <span className="font-mono-num text-[11px] text-[#22C55E]">
                      {format === "nine_cat"
                        ? `${lp.nine_cat_value.toFixed(2)}Z`
                        : `${getFpgByFormat(lp, format).toFixed(1)}/G`}
                    </span>
                    <span className="text-[10px] text-[#636B78]">x</span>
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-3 pt-1.5 border-t border-[#23272F]/60 text-[11px] font-mono-num tabular text-[#9BA3B0]">
                <span>PPG: <strong className="text-[#F3F5F8]">{seasonLineupTotals.ppg}</strong></span>
                <span>RPG: <strong className="text-[#F3F5F8]">{seasonLineupTotals.rpg}</strong></span>
                <span>APG: <strong className="text-[#F3F5F8]">{seasonLineupTotals.apg}</strong></span>
                <span>SPG: <strong className="text-[#F3F5F8]">{seasonLineupTotals.spg}</strong></span>
                <span>BPG: <strong className="text-[#F3F5F8]">{seasonLineupTotals.bpg}</strong></span>
                <span>3PM/G: <strong className="text-[#F3F5F8]">{seasonLineupTotals.fg3pg}</strong></span>
                <span>FG%: <strong className="text-[#F3F5F8]">{seasonLineupTotals.fgPct}%</strong></span>
                <span>FT%: <strong className="text-[#F3F5F8]">{seasonLineupTotals.ftPct}%</strong></span>
                <span>TO/G: <strong className="text-[#EF4444]">{seasonLineupTotals.tpg}</strong></span>
              </div>
            </div>
          )}
        </section>

        {scope === "season" ? (
          <>
            {/* Season Filter Bar */}
            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-3">
              <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center">
                <div className="md:col-span-3 relative">
                  <Search className="w-3.5 h-3.5 text-[#636B78] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Tìm cầu thủ (vd: Curry, Jokic)..."
                    data-testid="fantasy-search-input"
                    className="w-full bg-[#090A0C] border border-[#23272F] focus:border-[#3B82F6] outline-none rounded-sm pl-8 pr-2.5 py-1.5 text-xs text-[#F3F5F8] placeholder:text-[#636B78]"
                  />
                </div>

                <div className="md:col-span-2">
                  <select
                    aria-label="Filter season stats by NBA team"
                    value={teamFilter}
                    onChange={(e) => setTeamFilter(e.target.value)}
                    className="w-full bg-[#090A0C] border border-[#23272F] rounded-sm px-2 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
                  >
                    <option value="ALL">TẤT CẢ ĐỘI (30)</option>
                    {NBA_TEAMS.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.id} — {t.full_name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-3 flex flex-wrap items-center gap-1">
                  {(["ALL", "G", "F", "C"] as const).map((pos) => (
                    <button
                      key={pos}
                      type="button"
                      onClick={() => setPosFilter(pos)}
                      className={`px-2 py-1 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer ${
                        posFilter === pos
                          ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                          : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0]"
                      }`}
                    >
                      {pos}
                    </button>
                  ))}
                  <label className="ml-1 inline-flex items-center gap-1 text-[11px] font-mono-num text-[#9BA3B0] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={excludeOut}
                      onChange={(e) => setExcludeOut(e.target.checked)}
                      className="accent-[#3B82F6]"
                    />
                    <span>Bỏ OUT</span>
                  </label>
                </div>

                <div className="md:col-span-2">
                  <select
                    aria-label="Minimum games played filter"
                    data-testid="fantasy-season-mingp"
                    value={seasonMinGp}
                    onChange={(e) =>
                      setSeasonMinGp(Number(e.target.value) as 0 | 5 | 10 | 15)
                    }
                    className="w-full bg-[#090A0C] border border-[#23272F] rounded-sm px-2 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
                  >
                    <option value={0}>SỐ TRẬN: TẤT CẢ</option>
                    <option value={5}>TỐI THIỂU 5 GP</option>
                    <option value={10}>TỐI THIỂU 10 GP</option>
                    <option value={15}>TỐI THIỂU 15 GP</option>
                  </select>
                </div>

                <div className="md:col-span-2">
                  <select
                    aria-label="Sort season Fantasy leaderboard"
                    value={seasonSort}
                    onChange={(e) => setSeasonSort(e.target.value as SeasonSortKey)}
                    className="w-full bg-[#090A0C] border border-[#23272F] rounded-sm px-2 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
                  >
                    <option value="fpg">SORT: FP/G (TB MÙA)</option>
                    <option value="fpts">SORT: TỔNG FPTS</option>
                    <option value="fpm">SORT: FP/MIN</option>
                    <option value="nine_cat">SORT: 9-CAT VALUE</option>
                    <option value="ppg">SORT: PPG</option>
                    <option value="rpg">SORT: RPG</option>
                    <option value="apg">SORT: APG</option>
                    <option value="spg">SORT: SPG</option>
                    <option value="bpg">SORT: BPG</option>
                    <option value="fg3pg">SORT: 3PM/G</option>
                    <option value="gp">SORT: SỐ TRẬN (GP)</option>
                  </select>
                </div>
              </div>
            </div>

            {/* Season Averages Leaderboard Table */}
            <section className="bg-[#111317] border border-[#23272F] rounded-sm overflow-hidden">
              <div className="overflow-x-auto cw-scroll">
                <table
                  data-testid="fantasy-season-table"
                  className="w-full border-collapse text-xs text-left min-w-[1060px]"
                >
                  <thead>
                    <tr className="border-b border-[#23272F] bg-[#0D0F13] text-[10px] font-mono-num uppercase text-[#636B78]">
                      <th className="px-2 py-2 w-8 text-center">PIN</th>
                      <th className="px-2 py-2 w-8 text-center">#</th>
                      <th className="sticky left-0 z-10 bg-[#0D0F13] px-3 py-2 border-r border-[#23272F] min-w-[180px]">
                        CẦU THỦ
                      </th>
                      <th className="px-2 py-2">TEAM</th>
                      <th className="px-2 py-2 text-right">GP</th>
                      <th className="px-2 py-2 text-right">MPG</th>
                      <th className="px-2.5 py-2 text-right text-[#F3F5F8]">
                        {format === "nine_cat" ? "9-CAT" : "FP/G"}
                      </th>
                      <th className="px-2 py-2 text-right">TỔNG FPTS</th>
                      <th className="px-2 py-2 text-right">FP/M</th>
                      <th className="px-2 py-2 text-right">9-CAT</th>
                      <th className="px-2 py-2 text-right">PPG</th>
                      <th className="px-2 py-2 text-right">RPG</th>
                      <th className="px-2 py-2 text-right">APG</th>
                      <th className="px-2 py-2 text-right">SPG</th>
                      <th className="px-2 py-2 text-right">BPG</th>
                      <th className="px-2 py-2 text-right">3PM/G</th>
                      <th className="px-2 py-2 text-right">FG%</th>
                      <th className="px-2 py-2 text-right">FT%</th>
                      <th className="px-2 py-2 text-right">TO/G</th>
                      <th className="px-2 py-2 text-center">DD/TD</th>
                    </tr>
                  </thead>
                  <tbody>
                    {seasonSortedAndFiltered.length === 0 ? (
                      <tr>
                        <td
                          colSpan={20}
                          className="px-4 py-10 text-center font-mono-num text-[#636B78]"
                        >
                          KHÔNG TÌM THẤY CẦU THỦ CHO BỘ LỌC HIỆN TẠI
                        </td>
                      </tr>
                    ) : (
                      seasonSortedAndFiltered.map((p, idx) => {
                        const isPinned = lineupKeys.includes(p.player_key);
                        const isExpanded = expandedKey === p.player_key;
                        const primaryVal =
                          format === "nine_cat"
                            ? `${p.nine_cat_value >= 0 ? "+" : ""}${p.nine_cat_value.toFixed(2)}`
                            : getFpgByFormat(p, format).toFixed(1);

                        return (
                          <Fragment key={p.player_key}>
                            <tr
                              data-testid="fantasy-season-row"
                              onClick={() =>
                                setExpandedKey(isExpanded ? null : p.player_key)
                              }
                              className="border-b border-[#23272F]/60 hover:bg-[#181B20] transition-colors cursor-pointer group"
                            >
                              <td
                                className="px-2 py-2 text-center"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  data-testid="fantasy-pin-btn"
                                  aria-label={`Pin ${p.player_name} to lineup`}
                                  onClick={() => togglePin(p.player_key)}
                                  className={`p-1 rounded-sm cursor-pointer ${
                                    isPinned
                                      ? "text-[#F59E0B]"
                                      : "text-[#636B78] hover:text-[#F3F5F8]"
                                  }`}
                                >
                                  <Star
                                    className="w-3.5 h-3.5"
                                    fill={isPinned ? "currentColor" : "none"}
                                  />
                                </button>
                              </td>
                              <td className="px-2 py-2 text-center font-mono-num tabular text-[#636B78]">
                                {idx + 1}
                              </td>
                              <td className="sticky left-0 z-10 bg-[#111317] group-hover:bg-[#181B20] px-3 py-2 border-r border-[#23272F]">
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="font-medium text-[#F3F5F8] truncate">
                                    {p.player_name}
                                  </span>
                                  <div className="flex items-center gap-1 shrink-0">
                                    {p.injury_status && p.injury_status !== "AVAILABLE" && (
                                      <span
                                        className={`px-1 py-0.2 text-[9px] font-mono-num uppercase border rounded-sm ${
                                          p.injury_status === "OUT"
                                            ? "border-[#EF4444]/40 text-[#EF4444] bg-[#EF4444]/10"
                                            : "border-[#F59E0B]/40 text-[#F59E0B] bg-[#F59E0B]/10"
                                        }`}
                                      >
                                        {p.injury_status === "QUESTIONABLE" ? "GTD" : p.injury_status}
                                      </span>
                                    )}
                                    <span className="text-[10px] font-mono-num text-[#636B78]">
                                      {p.position}
                                    </span>
                                    {isExpanded ? (
                                      <ChevronUp className="w-3 h-3 text-[#636B78]" />
                                    ) : (
                                      <ChevronDown className="w-3 h-3 text-[#636B78]" />
                                    )}
                                  </div>
                                </div>
                              </td>
                              <td className="px-2 py-2 font-display font-bold text-[#F3F5F8]">
                                <span className="inline-flex items-center gap-1.5">
                                  <span
                                    className="w-1.5 h-3 shrink-0"
                                    style={{ backgroundColor: p.team_color }}
                                  />
                                  <span>{p.team_id}</span>
                                </span>
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#F3F5F8]">
                                {p.gp}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.avg_min.toFixed(1)}
                              </td>
                              <td className="px-2.5 py-2 text-right font-mono-num tabular font-bold text-[#22C55E]">
                                {primaryVal}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#F3F5F8]">
                                {getFptsByFormat(p, format).toFixed(1)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {getFpmByFormat(p, format).toFixed(2)}
                              </td>
                              <td
                                className={`px-2 py-2 text-right font-mono-num tabular ${
                                  p.nine_cat_value >= 0.5
                                    ? "text-[#22C55E]"
                                    : p.nine_cat_value < 0
                                      ? "text-[#EF4444]"
                                      : "text-[#9BA3B0]"
                                }`}
                              >
                                {p.nine_cat_value >= 0 ? "+" : ""}
                                {p.nine_cat_value.toFixed(2)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#F3F5F8]">
                                {p.ppg.toFixed(1)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.rpg.toFixed(1)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.apg.toFixed(1)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.spg.toFixed(1)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.bpg.toFixed(1)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.fg3pg.toFixed(1)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.fg_pct.toFixed(1)}%
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.ft_pct.toFixed(1)}%
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#EF4444]">
                                {p.tpg.toFixed(1)}
                              </td>
                              <td className="px-2 py-2 text-center font-mono-num tabular text-[#F59E0B]">
                                {p.dd > 0 || p.td > 0 ? `${p.dd}/${p.td}` : "—"}
                              </td>
                            </tr>

                            {isExpanded && (
                              <tr
                                data-testid="fantasy-season-detail-panel"
                                className="bg-[#0D0F13] border-b border-[#23272F]"
                              >
                                <td colSpan={20} className="px-4 py-3 space-y-2.5">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="text-[11px] font-mono-num uppercase text-[#F3F5F8] font-semibold">
                                      HỒ SƠ MÙA {seasonPayload.season} — {p.player_name} ({p.team_id}) | {p.gp} GP ({p.total_min.toFixed(0)} MIN)
                                    </span>
                                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono-num">
                                      {(
                                        [
                                          ["PTS", p.cat_z.pts],
                                          ["REB", p.cat_z.reb],
                                          ["AST", p.cat_z.ast],
                                          ["STL", p.cat_z.stl],
                                          ["BLK", p.cat_z.blk],
                                          ["3PM", p.cat_z.fg3m],
                                          ["FG%", p.cat_z.fg_pct],
                                          ["FT%", p.cat_z.ft_pct],
                                          ["TOV", p.cat_z.tov],
                                        ] as Array<[string, number]>
                                      ).map(([k, zv]) => (
                                        <span
                                          key={k}
                                          className={`px-1.5 py-0.5 border rounded-sm ${zTone(zv)}`}
                                        >
                                          {k}: {zv >= 0 ? "+" : ""}
                                          {zv.toFixed(2)}
                                        </span>
                                      ))}
                                    </div>
                                  </div>

                                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-[11px] font-mono-num tabular">
                                    <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2">
                                      <div className="text-[#636B78] uppercase">YAHOO / NBA</div>
                                      <div className="text-[#22C55E] font-bold mt-0.5">
                                        {p.fpg_yahoo.toFixed(1)} FP/G | {p.fpts_yahoo.toFixed(1)} TỔNG
                                      </div>
                                    </div>
                                    <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2">
                                      <div className="text-[#636B78] uppercase">ESPN PTS</div>
                                      <div className="text-[#F3F5F8] font-bold mt-0.5">
                                        {p.fpg_espn.toFixed(1)} FP/G | {p.fpts_espn.toFixed(1)} TỔNG
                                      </div>
                                    </div>
                                    <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2">
                                      <div className="text-[#636B78] uppercase">SLEEPER</div>
                                      <div className="text-[#3B82F6] font-bold mt-0.5">
                                        {p.fpg_sleeper.toFixed(1)} FP/G | {p.fpts_sleeper.toFixed(1)} TỔNG
                                      </div>
                                    </div>
                                    <div className="bg-[#111317] border border-[#23272F] rounded-sm p-2">
                                      <div className="text-[#636B78] uppercase">NÉM RỔ &amp; MỐC MÙA</div>
                                      <div className="text-[#9BA3B0] mt-0.5">
                                        FG {p.fgm}-{p.fga} | FT {p.ftm}-{p.fta} | 3P {p.fg3m}-{p.fg3a} | DD/TD: {p.dd}/{p.td}
                                      </div>
                                    </div>
                                  </div>

                                  {p.injury_detail && (
                                    <div className="bg-[#111317] border border-[#EF4444]/40 rounded-sm p-2 text-xs text-[#F3F5F8]">
                                      <span className="font-mono-num uppercase text-[#EF4444] font-bold mr-2">
                                        {p.injury_status ?? "INJURY"}:
                                      </span>
                                      <span className="text-[#9BA3B0]">{p.injury_detail}</span>
                                    </div>
                                  )}
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        ) : (
        subTab === "leaderboard" ? (
          <>
            {/* Filter Bar & Day Selector */}
            <div className="bg-[#111317] border border-[#23272F] rounded-sm p-3 space-y-2.5">
              <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-center">
                <div className="md:col-span-4 relative">
                  <Search className="w-3.5 h-3.5 text-[#636B78] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Tìm cầu thủ, đội (LAL, BOS), vị trí..."
                    data-testid="fantasy-search-input"
                    className="w-full bg-[#090A0C] border border-[#23272F] focus:border-[#3B82F6] outline-none rounded-sm pl-8 pr-2.5 py-1.5 text-xs text-[#F3F5F8] placeholder:text-[#636B78]"
                  />
                </div>

                <div className="md:col-span-3">
                  <select
                    aria-label="Filter by NBA team"
                    value={teamFilter}
                    onChange={(e) => setTeamFilter(e.target.value)}
                    className="w-full bg-[#090A0C] border border-[#23272F] rounded-sm px-2.5 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
                  >
                    <option value="ALL">TẤT CẢ ĐỘI (30)</option>
                    {NBA_TEAMS.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.id} — {t.full_name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-3 flex items-center gap-1">
                  {(["ALL", "G", "F", "C"] as const).map((pos) => (
                    <button
                      key={pos}
                      type="button"
                      onClick={() => setPosFilter(pos)}
                      className={`px-2 py-1 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer ${
                        posFilter === pos
                          ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                          : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0]"
                      }`}
                    >
                      {pos}
                    </button>
                  ))}
                  <label className="ml-2 inline-flex items-center gap-1.5 text-[11px] font-mono-num text-[#9BA3B0] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={excludeOut}
                      onChange={(e) => setExcludeOut(e.target.checked)}
                      className="accent-[#3B82F6]"
                    />
                    <span>Bỏ OUT</span>
                  </label>
                </div>

                <div className="md:col-span-2">
                  <select
                    aria-label="Sort Fantasy leaderboard"
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value as SortKey)}
                    className="w-full bg-[#090A0C] border border-[#23272F] rounded-sm px-2.5 py-1.5 text-xs font-mono-num text-[#F3F5F8]"
                  >
                    <option value="fpts">SORT: TỔNG FPTS</option>
                    <option value="fpg">SORT: TB / TRẬN (FP/G)</option>
                    <option value="fpm">SORT: HIỆU SUẤT (FP/M)</option>
                    <option value="nine_cat">SORT: 9-CAT VALUE</option>
                    <option value="pts">SORT: PTS</option>
                    <option value="reb">SORT: REB</option>
                    <option value="ast">SORT: AST</option>
                    <option value="stl">SORT: STL</option>
                    <option value="blk">SORT: BLK</option>
                    <option value="fg3m">SORT: 3PM</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[#23272F]/60">
                <span className="text-[10px] font-mono-num uppercase text-[#636B78] mr-1">
                  NGÀY TRONG VÒNG:
                </span>
                <button
                  type="button"
                  onClick={() => void loadRound(roundOffset, null)}
                  className={`px-2 py-0.5 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer ${
                    dayFilter === null
                      ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                      : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0]"
                  }`}
                >
                  CẢ VÒNG (7 NGÀY)
                </button>
                {payload.round.dates.map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => void loadRound(roundOffset, d)}
                    className={`px-2 py-0.5 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer ${
                      dayFilter === d
                        ? "border-[#3B82F6] bg-[#3B82F6]/15 text-[#F3F5F8]"
                        : "border-[#23272F] bg-[#0D0F13] text-[#9BA3B0]"
                    }`}
                  >
                    {formatShortDay(d)}
                  </button>
                ))}
              </div>
            </div>

            {/* Fantasy Leaderboard Table */}
            <section className="bg-[#111317] border border-[#23272F] rounded-sm overflow-hidden">
              <div className="overflow-x-auto cw-scroll">
                <table
                  data-testid="fantasy-table"
                  className="w-full border-collapse text-xs text-left min-w-[1040px]"
                >
                  <thead>
                    <tr className="border-b border-[#23272F] bg-[#0D0F13] text-[10px] font-mono-num uppercase text-[#636B78]">
                      <th className="px-2 py-2 w-8 text-center">PIN</th>
                      <th className="px-2 py-2 w-8 text-center">#</th>
                      <th className="sticky left-0 z-10 bg-[#0D0F13] px-3 py-2 border-r border-[#23272F] min-w-[175px]">
                        CẦU THỦ
                      </th>
                      <th className="px-2 py-2">TEAM</th>
                      <th className="px-2 py-2 text-right">GP/REM</th>
                      <th className="px-2 py-2 text-right">MIN</th>
                      <th className="px-2.5 py-2 text-right text-[#F3F5F8]">FPTS</th>
                      <th className="px-2 py-2 text-right">FP/G</th>
                      <th className="px-2 py-2 text-right">FP/M</th>
                      <th className="px-2 py-2 text-right">9-CAT</th>
                      <th className="px-2 py-2 text-right">PTS</th>
                      <th className="px-2 py-2 text-right">REB</th>
                      <th className="px-2 py-2 text-right">AST</th>
                      <th className="px-2 py-2 text-right">STL</th>
                      <th className="px-2 py-2 text-right">BLK</th>
                      <th className="px-2 py-2 text-right">3PM</th>
                      <th className="px-2 py-2 text-right">FG%</th>
                      <th className="px-2 py-2 text-right">FT%</th>
                      <th className="px-2 py-2 text-right">TOV</th>
                      <th className="px-2 py-2 text-center">DD/TD</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedAndFiltered.length === 0 ? (
                      <tr>
                        <td
                          colSpan={20}
                          className="px-4 py-10 text-center font-mono-num text-[#636B78]"
                        >
                          {payload.round.status === "UPCOMING"
                            ? "VÒNG ĐẤU SẮP DIỄN RA — CHUYỂN TAB 'LỊCH VÒNG & STREAMER' ĐỂ XEM LỊCH 30 ĐỘI"
                            : "CHƯA CÓ CHỈ SỐ CẦU THỦ CHO BỘ LỌC HIỆN TẠI"}
                        </td>
                      </tr>
                    ) : (
                      sortedAndFiltered.map((p, idx) => {
                        const isPinned = lineupKeys.includes(p.player_key);
                        const isExpanded = expandedKey === p.player_key;
                        const tok = flashTokens[p.player_key] ?? 0;
                        const primaryScore =
                          format === "nine_cat"
                            ? `${p.nine_cat_value >= 0 ? "+" : ""}${p.nine_cat_value.toFixed(2)}`
                            : getFptsByFormat(p, format).toFixed(1);

                        return (
                          <Fragment key={p.player_key}>
                            <tr
                              data-testid="fantasy-player-row"
                              onClick={() =>
                                setExpandedKey(isExpanded ? null : p.player_key)
                              }
                              className="border-b border-[#23272F]/60 hover:bg-[#181B20] transition-colors cursor-pointer group"
                            >
                              <td
                                className="px-2 py-2 text-center"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <button
                                  type="button"
                                  data-testid="fantasy-pin-btn"
                                  aria-label={`Pin ${p.player_name} to lineup`}
                                  onClick={() => togglePin(p.player_key)}
                                  className={`p-1 rounded-sm cursor-pointer ${
                                    isPinned
                                      ? "text-[#F59E0B]"
                                      : "text-[#636B78] hover:text-[#F3F5F8]"
                                  }`}
                                >
                                  <Star
                                    className="w-3.5 h-3.5"
                                    fill={isPinned ? "currentColor" : "none"}
                                  />
                                </button>
                              </td>
                              <td className="px-2 py-2 text-center font-mono-num tabular text-[#636B78]">
                                {idx + 1}
                              </td>
                              <td className="sticky left-0 z-10 bg-[#111317] group-hover:bg-[#181B20] px-3 py-2 border-r border-[#23272F]">
                                <div className="flex items-center justify-between gap-1.5">
                                  <div className="flex items-center gap-1.5 min-w-0">
                                    {p.is_live_game && (
                                      <span
                                        className="inline-block w-1.5 h-1.5 rounded-full bg-[#22C55E] shrink-0"
                                        title="Đang thi đấu trực tiếp"
                                      />
                                    )}
                                    <span className="font-medium text-[#F3F5F8] truncate">
                                      {p.player_name}
                                    </span>
                                  </div>
                                  <div className="flex items-center gap-1 shrink-0">
                                    {p.injury_status && p.injury_status !== "AVAILABLE" && (
                                      <span
                                        className={`px-1 py-0.2 text-[9px] font-mono-num uppercase border rounded-sm ${
                                          p.injury_status === "OUT"
                                            ? "border-[#EF4444]/40 text-[#EF4444] bg-[#EF4444]/10"
                                            : "border-[#F59E0B]/40 text-[#F59E0B] bg-[#F59E0B]/10"
                                        }`}
                                      >
                                        {p.injury_status === "QUESTIONABLE" ? "GTD" : p.injury_status}
                                      </span>
                                    )}
                                    <span className="text-[10px] font-mono-num text-[#636B78]">
                                      {p.position}
                                    </span>
                                    {isExpanded ? (
                                      <ChevronUp className="w-3 h-3 text-[#636B78]" />
                                    ) : (
                                      <ChevronDown className="w-3 h-3 text-[#636B78]" />
                                    )}
                                  </div>
                                </div>
                              </td>
                              <td className="px-2 py-2 font-display font-bold text-[#F3F5F8]">
                                <span className="inline-flex items-center gap-1.5">
                                  <span
                                    className="w-1.5 h-3 shrink-0"
                                    style={{ backgroundColor: p.team_color }}
                                  />
                                  <span>{p.team_id}</span>
                                </span>
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.gp}
                                <span className="text-[#636B78]">/{p.team_games_total}</span>{" "}
                                {p.team_games_remaining > 0 && (
                                  <span className="text-[#3B82F6]">(+{p.team_games_remaining})</span>
                                )}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.total_min.toFixed(0)}
                              </td>
                              <td
                                key={`fpts-${tok}`}
                                className={`px-2.5 py-2 text-right font-mono-num tabular font-bold text-[#22C55E] ${
                                  tok > 0 ? "flash-update" : ""
                                }`}
                              >
                                {primaryScore}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#F3F5F8]">
                                {getFpgByFormat(p, format).toFixed(1)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {getFpmByFormat(p, format).toFixed(2)}
                              </td>
                              <td
                                className={`px-2 py-2 text-right font-mono-num tabular ${
                                  p.nine_cat_value >= 0.5
                                    ? "text-[#22C55E]"
                                    : p.nine_cat_value < 0
                                      ? "text-[#EF4444]"
                                      : "text-[#9BA3B0]"
                                }`}
                              >
                                {p.nine_cat_value >= 0 ? "+" : ""}
                                {p.nine_cat_value.toFixed(2)}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#F3F5F8]">
                                {p.pts}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.reb}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.ast}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.stl}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.blk}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.fg3m}
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.fg_pct.toFixed(1)}%
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#9BA3B0]">
                                {p.ft_pct.toFixed(1)}%
                              </td>
                              <td className="px-2 py-2 text-right font-mono-num tabular text-[#EF4444]">
                                {p.tov}
                              </td>
                              <td className="px-2 py-2 text-center font-mono-num tabular text-[#F59E0B]">
                                {p.dd > 0 || p.td > 0 ? `${p.dd}/${p.td}` : "—"}
                              </td>
                            </tr>

                            {isExpanded && (
                              <tr
                                data-testid="fantasy-game-log-panel"
                                className="bg-[#0D0F13] border-b border-[#23272F]"
                              >
                                <td colSpan={20} className="px-4 py-3 space-y-2.5">
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="text-[11px] font-mono-num uppercase text-[#F3F5F8] font-semibold">
                                      CHI TIẾT TỪNG TRẬN TRONG VÒNG — {p.player_name} ({p.team_id})
                                    </span>
                                    <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-mono-num">
                                      {(
                                        [
                                          ["PTS", p.cat_z.pts],
                                          ["REB", p.cat_z.reb],
                                          ["AST", p.cat_z.ast],
                                          ["STL", p.cat_z.stl],
                                          ["BLK", p.cat_z.blk],
                                          ["3PM", p.cat_z.fg3m],
                                          ["FG%", p.cat_z.fg_pct],
                                          ["FT%", p.cat_z.ft_pct],
                                          ["TOV", p.cat_z.tov],
                                        ] as Array<[string, number]>
                                      ).map(([k, zv]) => (
                                        <span
                                          key={k}
                                          className={`px-1.5 py-0.5 border rounded-sm ${zTone(zv)}`}
                                        >
                                          {k}: {zv >= 0 ? "+" : ""}
                                          {zv.toFixed(2)}
                                        </span>
                                      ))}
                                    </div>
                                  </div>

                                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                                    {p.game_logs.map((gl) => (
                                      <div
                                        key={gl.game_id}
                                        className="bg-[#111317] border border-[#23272F] rounded-sm p-2 text-[11px] font-mono-num tabular"
                                      >
                                        <div className="flex items-center justify-between border-b border-[#23272F]/60 pb-1 mb-1">
                                          <span className="text-[#F3F5F8] font-semibold">
                                            {formatShortDay(gl.game_date)} vs {gl.opponent_id}
                                          </span>
                                          <span className="text-[#22C55E] font-bold">
                                            {gl.fpts_yahoo.toFixed(1)} Y! | {gl.fpts_espn.toFixed(1)} E
                                          </span>
                                        </div>
                                        <div className="text-[#9BA3B0]">
                                          {gl.minutes} MIN | {gl.pts}P {gl.reb}R {gl.ast}A {gl.stl}S {gl.blk}B ({gl.fg3m} 3PM, {gl.tov} TO)
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        ) : (
          /* Schedule Volume & Streamer Radar */
          <div data-testid="fantasy-schedule-view" className="grid grid-cols-1 lg:grid-cols-12 gap-3">
            <section className="lg:col-span-8 bg-[#111317] border border-[#23272F] rounded-sm overflow-hidden">
              <div className="px-3 py-2.5 border-b border-[#23272F] bg-[#14171C] flex items-center justify-between">
                <h2 className="font-display font-bold text-xs uppercase tracking-wider text-[#F3F5F8]">
                  LỊCH THI ĐẤU 30 ĐỘI TRONG VÒNG ({payload.round.label})
                </h2>
                <span className="text-[10px] font-mono-num text-[#636B78]">
                  SORTED BY REMAINING &amp; TOTAL VOLUME
                </span>
              </div>
              <div className="overflow-x-auto cw-scroll">
                <table className="w-full border-collapse text-xs text-left min-w-[700px]">
                  <thead>
                    <tr className="border-b border-[#23272F] bg-[#0D0F13] text-[10px] font-mono-num uppercase text-[#636B78]">
                      <th className="px-3 py-2">TEAM</th>
                      <th className="px-2 py-2 text-right">REM/TOT</th>
                      <th className="px-2 py-2 text-center">B2B</th>
                      {payload.round.dates.map((d) => (
                        <th key={d} className="px-2 py-2 text-center">
                          {formatShortDay(d)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {payload.team_schedule.map((row) => {
                      const byDate = new Map<string, typeof row.games[number]>();
                      for (const g of row.games) {
                        byDate.set(g.game_date, g);
                      }
                      return (
                        <tr
                          key={row.team_id}
                          className="border-b border-[#23272F]/60 hover:bg-[#181B20]"
                        >
                          <td className="px-3 py-1.5 font-display font-bold text-[#F3F5F8]">
                            <span className="inline-flex items-center gap-1.5">
                              <span
                                className="w-1.5 h-3 shrink-0"
                                style={{ backgroundColor: row.team_color }}
                              />
                              <span>{row.team_id}</span>
                            </span>
                          </td>
                          <td className="px-2 py-1.5 text-right font-mono-num tabular">
                            <span className="text-[#3B82F6] font-bold">{row.remaining}</span>
                            <span className="text-[#636B78]">/{row.total}</span>
                          </td>
                          <td className="px-2 py-1.5 text-center font-mono-num">
                            {row.has_b2b ? (
                              <span className="px-1 py-0.2 text-[9px] border border-[#F59E0B]/40 text-[#F59E0B] bg-[#F59E0B]/10 rounded-sm">
                                B2B
                              </span>
                            ) : (
                              <span className="text-[#636B78]">—</span>
                            )}
                          </td>
                          {payload.round.dates.map((d) => {
                            const g = byDate.get(d);
                            if (!g) {
                              return (
                                <td
                                  key={d}
                                  className="px-2 py-1.5 text-center font-mono-num text-[#636B78]/50"
                                >
                                  ·
                                </td>
                              );
                            }
                            const cls =
                              g.status === "LIVE" || g.status === "HALFTIME"
                                ? "text-[#22C55E] font-bold"
                                : g.status === "FINAL"
                                  ? "text-[#9BA3B0]"
                                  : "text-[#3B82F6] font-medium";
                            return (
                              <td
                                key={d}
                                className={`px-2 py-1.5 text-center font-mono-num text-[11px] whitespace-nowrap ${cls}`}
                              >
                                {g.home_away === "AWAY" ? `@${g.opponent_id}` : g.opponent_id}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            <aside className="lg:col-span-4 bg-[#111317] border border-[#23272F] rounded-sm overflow-hidden flex flex-col">
              <div className="px-3 py-2.5 border-b border-[#23272F] bg-[#14171C]">
                <h2 className="font-display font-bold text-xs uppercase tracking-wider text-[#F3F5F8]">
                  WAIVER STREAMER RADAR (CÒN &gt;= 2 TRẬN)
                </h2>
                <p className="text-[11px] text-[#9BA3B0]">
                  Tối ưu lượt ra sân còn lại trong vòng đấu dựa trên FP/G và lịch đội.
                </p>
              </div>
              <div className="divide-y divide-[#23272F]">
                {streamers.length === 0 ? (
                  <div className="p-6 text-center text-xs font-mono-num text-[#636B78]">
                    VÒNG ĐẤU KHÔNG CÒN LƯỢT STREAMER &gt;= 2 TRẬN
                  </div>
                ) : (
                  streamers.map((sp) => {
                    const isPinned = lineupKeys.includes(sp.player_key);
                    return (
                      <div
                        key={sp.player_key}
                        className="px-3 py-2 flex items-center justify-between gap-2 hover:bg-[#181B20]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className="w-1.5 h-3 shrink-0"
                              style={{ backgroundColor: sp.team_color }}
                            />
                            <span className="text-xs font-medium text-[#F3F5F8] truncate">
                              {sp.player_name}
                            </span>
                            <span className="text-[10px] font-mono-num text-[#636B78]">
                              {sp.team_id}
                            </span>
                          </div>
                          <div className="text-[11px] font-mono-num text-[#9BA3B0]">
                            <span className="text-[#3B82F6] font-semibold">
                              +{sp.team_games_remaining} TRẬN
                            </span>{" "}
                            | {getFpgByFormat(sp, format).toFixed(1)} FP/G | {getFpmByFormat(sp, format).toFixed(2)} FP/M
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => togglePin(sp.player_key)}
                          className={`px-2 py-1 text-[10px] font-mono-num uppercase border rounded-sm cursor-pointer shrink-0 ${
                            isPinned
                              ? "border-[#F59E0B] text-[#F59E0B] bg-[#F59E0B]/10"
                              : "border-[#23272F] text-[#9BA3B0] hover:text-[#F3F5F8]"
                          }`}
                        >
                          {isPinned ? "PINNED" : "+ PIN"}
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </aside>
          </div>
        )
        )}
      </main>
    </div>
  );
}
