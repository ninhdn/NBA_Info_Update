import type {
  FantasyGameLog,
  FantasyPlayerRoundSummary,
  FantasyRoundGame,
  FantasyRoundInfo,
  FantasySeasonPlayerSummary,
  FantasySeasonStatRow,
  FantasyTeamScheduleRow,
  GameStatus,
  InjuryReport,
  InjuryStatus,
  Team,
} from "@/lib/types";

export const SEASON_WEEK1_MONDAY_YMD = "2026-10-19";

export interface StatLineInput {
  pts: number;
  reb: number;
  ast: number;
  stl: number;
  blk: number;
  tov: number;
  fgm: number;
  fga: number;
  fg3m: number;
  ftm: number;
  fta: number;
}

function round1(val: number): number {
  return Number.isFinite(val) ? Math.round(val * 10) / 10 : 0;
}

function round2(val: number): number {
  return Number.isFinite(val) ? Math.round(val * 100) / 100 : 0;
}

function safeNum(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const ts = Date.parse(`${ymd}T12:00:00Z`) + deltaDays * 86_400_000;
  return new Date(ts).toISOString().slice(0, 10);
}

export function getEasternTodayYmd(nowUtc: Date = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(nowUtc);
}

function formatShortMmDd(ymd: string): string {
  const [, m, d] = ymd.split("-");
  const months = [
    "",
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const mIdx = Number.parseInt(m, 10);
  const dNum = Number.parseInt(d, 10);
  return `${months[mIdx] ?? m} ${dNum}`;
}

export function getFantasyRoundWindow(
  roundOffset = 0,
  nowUtc: Date = new Date(),
): FantasyRoundInfo {
  const todayEt = getEasternTodayYmd(nowUtc);
  const dt = new Date(`${todayEt}T12:00:00Z`);
  const utcDay = dt.getUTCDay(); // 0=Sun, 1=Mon, ...
  const diffToMon = utcDay === 0 ? -6 : 1 - utcDay;
  const currentMonday = addDaysYmd(todayEt, diffToMon);
  const startDate = addDaysYmd(currentMonday, Math.trunc(roundOffset) * 7);
  const endDate = addDaysYmd(startDate, 6);
  const dates: string[] = [];
  for (let i = 0; i < 7; i++) {
    dates.push(addDaysYmd(startDate, i));
  }

  const anchorMs = Date.parse(`${SEASON_WEEK1_MONDAY_YMD}T00:00:00Z`);
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const weekNum = Math.max(1, Math.floor((startMs - anchorMs) / (7 * 86_400_000)) + 1);
  const status: FantasyRoundInfo["status"] =
    roundOffset < 0 ? "FINAL" : roundOffset > 0 ? "UPCOMING" : "LIVE";

  return {
    round_number: weekNum,
    label: `Round ${weekNum} (${formatShortMmDd(startDate)} - ${formatShortMmDd(endDate)})`,
    start_date: startDate,
    end_date: endDate,
    dates,
    status,
  };
}

export function parseMinutesToDecimal(raw: string | number | null | undefined): number {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw > 0 ? round2(raw) : 0;
  }
  if (typeof raw !== "string") return 0;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "--" || trimmed === "-") return 0;
  if (trimmed.includes(":")) {
    const [mRaw, sRaw] = trimmed.split(":");
    const m = Number.parseInt(mRaw, 10);
    const s = Number.parseFloat(sRaw);
    const total = (Number.isFinite(m) ? m : 0) + (Number.isFinite(s) ? s / 60 : 0);
    return total > 0 ? round2(total) : 0;
  }
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) && n > 0 ? round2(n) : 0;
}

export function computeDoubleTriple(s: {
  pts: number;
  reb: number;
  ast: number;
  stl: number;
  blk: number;
}): { dd: number; td: number } {
  const cats = [
    safeNum(s.pts),
    safeNum(s.reb),
    safeNum(s.ast),
    safeNum(s.stl),
    safeNum(s.blk),
  ];
  const tens = cats.filter((v) => v >= 10).length;
  return {
    dd: tens >= 2 ? 1 : 0,
    td: tens >= 3 ? 1 : 0,
  };
}

export function computeYahooFpts(s: Pick<StatLineInput, "pts" | "reb" | "ast" | "stl" | "blk" | "tov">): number {
  const val =
    safeNum(s.pts) +
    safeNum(s.reb) * 1.2 +
    safeNum(s.ast) * 1.5 +
    safeNum(s.stl) * 3 +
    safeNum(s.blk) * 3 -
    safeNum(s.tov);
  return round1(val);
}

export function computeEspnFpts(s: StatLineInput): number {
  const val =
    safeNum(s.pts) +
    safeNum(s.fgm) * 2 -
    safeNum(s.fga) +
    safeNum(s.ftm) -
    safeNum(s.fta) +
    safeNum(s.fg3m) +
    safeNum(s.reb) +
    safeNum(s.ast) * 2 +
    safeNum(s.stl) * 4 +
    safeNum(s.blk) * 4 -
    safeNum(s.tov) * 2;
  return round1(val);
}

export function computeSleeperFpts(
  s: Pick<StatLineInput, "pts" | "reb" | "ast" | "stl" | "blk" | "fg3m" | "tov">,
  dd: number,
  td: number,
): number {
  const val =
    safeNum(s.pts) * 0.5 +
    safeNum(s.reb) +
    safeNum(s.ast) +
    safeNum(s.stl) * 2 +
    safeNum(s.blk) * 2 +
    safeNum(s.fg3m) * 0.5 -
    safeNum(s.tov) +
    safeNum(dd) * 1 +
    safeNum(td) * 2;
  return round1(val);
}

export function normalizePlayerKeyName(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function computeTeamRoundSchedule(
  games: FantasyRoundGame[],
  teams: Team[],
): FantasyTeamScheduleRow[] {
  const byTeam = new Map<
    string,
    Array<{
      game_id: string;
      game_date: string;
      opponent_id: string;
      home_away: "HOME" | "AWAY";
      status: GameStatus;
    }>
  >();

  for (const t of teams) {
    byTeam.set(t.id, []);
  }

  const sortedGames = [...games].sort(
    (a, b) => a.game_date.localeCompare(b.game_date) || a.start_time_utc.localeCompare(b.start_time_utc),
  );

  for (const g of sortedGames) {
    byTeam.get(g.away_team_id)?.push({
      game_id: g.game_id,
      game_date: g.game_date,
      opponent_id: g.home_team_id,
      home_away: "AWAY",
      status: g.status,
    });
    byTeam.get(g.home_team_id)?.push({
      game_id: g.game_id,
      game_date: g.game_date,
      opponent_id: g.away_team_id,
      home_away: "HOME",
      status: g.status,
    });
  }

  return teams
    .map((t) => {
      const list = byTeam.get(t.id) ?? [];
      const played = list.filter((g) => g.status === "FINAL").length;
      const live = list.filter((g) => g.status === "LIVE" || g.status === "HALFTIME").length;
      const remaining = list.filter((g) => g.status === "SCHEDULED" || g.status === "POSTPONED").length;

      let has_b2b = false;
      const uniqueDates = Array.from(new Set(list.map((g) => g.game_date))).sort();
      for (let i = 1; i < uniqueDates.length; i++) {
        const diffDays =
          (Date.parse(`${uniqueDates[i]}T00:00:00Z`) -
            Date.parse(`${uniqueDates[i - 1]}T00:00:00Z`)) /
          86_400_000;
        if (Math.round(diffDays) === 1) {
          has_b2b = true;
          break;
        }
      }

      return {
        team_id: t.id,
        team_name: t.full_name,
        team_color: t.primary_color,
        played,
        live,
        remaining,
        total: list.length,
        has_b2b,
        games: list,
      };
    })
    .sort(
      (a, b) =>
        b.remaining - a.remaining ||
        b.total - a.total ||
        b.live - a.live ||
        a.team_id.localeCompare(b.team_id),
    );
}

function clampZ(z: number): number {
  if (!Number.isFinite(z)) return 0;
  return round2(Math.max(-4, Math.min(4, z)));
}

function meanStd(values: number[]): { mean: number; std: number } {
  if (values.length === 0) return { mean: 0, std: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length;
  return { mean, std: Math.sqrt(variance) };
}

export function aggregateFantasyRound(
  logs: FantasyGameLog[],
  games: FantasyRoundGame[],
  teams: Team[],
  injuries: InjuryReport[],
  dayFilter?: string | null,
): FantasyPlayerRoundSummary[] {
  const teamMap = new Map(teams.map((t) => [t.id, t]));
  const scheduleRows = computeTeamRoundSchedule(games, teams);
  const scheduleMap = new Map(scheduleRows.map((s) => [s.team_id, s]));

  const liveTeams = new Set<string>();
  for (const g of games) {
    if (g.status === "LIVE" || g.status === "HALFTIME") {
      liveTeams.add(g.away_team_id);
      liveTeams.add(g.home_team_id);
    }
  }

  const injByName = new Map<string, { status: InjuryStatus; detail: string }>();
  for (const inj of injuries) {
    if (!inj.player_name) continue;
    const key = normalizePlayerKeyName(inj.player_name);
    if (!injByName.has(key)) {
      injByName.set(key, { status: inj.status, detail: inj.injury_detail });
    }
  }

  const filteredLogs = dayFilter ? logs.filter((l) => l.game_date === dayFilter) : logs;
  const grouped = new Map<string, FantasyGameLog[]>();

  for (const row of filteredLogs) {
    const mins = parseMinutesToDecimal(row.minutes);
    const hasStats =
      mins > 0 ||
      row.pts > 0 ||
      row.reb > 0 ||
      row.ast > 0 ||
      row.stl > 0 ||
      row.blk > 0 ||
      row.fga > 0;
    if (!hasStats) continue;
    const list = grouped.get(row.player_key) ?? [];
    list.push(row);
    grouped.set(row.player_key, list);
  }

  const basePlayers: FantasyPlayerRoundSummary[] = [];

  for (const [playerKey, pLogs] of grouped.entries()) {
    const orderedLogs = [...pLogs].sort(
      (a, b) => a.game_date.localeCompare(b.game_date) || a.game_id.localeCompare(b.game_id),
    );
    const latest = orderedLogs[orderedLogs.length - 1];
    const teamInfo = teamMap.get(latest.team_id);
    const sched = scheduleMap.get(latest.team_id);
    const gp = orderedLogs.length;

    let totalMin = 0;
    let pts = 0;
    let reb = 0;
    let ast = 0;
    let stl = 0;
    let blk = 0;
    let tov = 0;
    let fgm = 0;
    let fga = 0;
    let fg3m = 0;
    let fg3a = 0;
    let ftm = 0;
    let fta = 0;
    let dd = 0;
    let td = 0;
    let fptsYahoo = 0;
    let fptsEspn = 0;
    let fptsSleeper = 0;

    for (const l of orderedLogs) {
      totalMin += parseMinutesToDecimal(l.minutes);
      pts += safeNum(l.pts);
      reb += safeNum(l.reb);
      ast += safeNum(l.ast);
      stl += safeNum(l.stl);
      blk += safeNum(l.blk);
      tov += safeNum(l.tov);
      fgm += safeNum(l.fgm);
      fga += safeNum(l.fga);
      fg3m += safeNum(l.fg3m);
      fg3a += safeNum(l.fg3a);
      ftm += safeNum(l.ftm);
      fta += safeNum(l.fta);
      dd += safeNum(l.dd);
      td += safeNum(l.td);
      fptsYahoo += safeNum(l.fpts_yahoo);
      fptsEspn += safeNum(l.fpts_espn);
      fptsSleeper += safeNum(l.fpts_sleeper);
    }

    const totalMinR = round1(totalMin);
    const fy = round1(fptsYahoo);
    const fe = round1(fptsEspn);
    const fs = round1(fptsSleeper);
    const inj = injByName.get(normalizePlayerKeyName(latest.player_name));

    basePlayers.push({
      player_key: playerKey,
      player_id: latest.player_id ?? null,
      player_name: latest.player_name,
      team_id: latest.team_id,
      team_color: teamInfo?.primary_color ?? "#3B82F6",
      position: latest.position || "G/F",
      gp,
      team_games_total: sched?.total ?? gp,
      team_games_remaining: sched?.remaining ?? 0,
      total_min: totalMinR,
      avg_min: round1(totalMin / gp),
      pts,
      reb,
      ast,
      stl,
      blk,
      tov,
      fgm,
      fga,
      fg3m,
      fg3a,
      ftm,
      fta,
      fg_pct: fga > 0 ? round1((fgm / fga) * 100) : 0,
      ft_pct: fta > 0 ? round1((ftm / fta) * 100) : 0,
      dd,
      td,
      fpts_yahoo: fy,
      fpts_espn: fe,
      fpts_sleeper: fs,
      fpg_yahoo: round1(fy / gp),
      fpg_espn: round1(fe / gp),
      fpg_sleeper: round1(fs / gp),
      fpm_yahoo: totalMin > 0 ? round2(fy / totalMin) : 0,
      fpm_espn: totalMin > 0 ? round2(fe / totalMin) : 0,
      fpm_sleeper: totalMin > 0 ? round2(fs / totalMin) : 0,
      nine_cat_value: 0,
      cat_z: {
        pts: 0,
        reb: 0,
        ast: 0,
        stl: 0,
        blk: 0,
        fg3m: 0,
        fg_pct: 0,
        ft_pct: 0,
        tov: 0,
      },
      injury_status: inj?.status ?? null,
      injury_detail: inj?.detail ?? null,
      is_live_game: liveTeams.has(latest.team_id),
      game_logs: orderedLogs.map((l) => ({
        game_id: l.game_id,
        game_date: l.game_date,
        opponent_id: l.opponent_id,
        minutes: l.minutes,
        pts: l.pts,
        reb: l.reb,
        ast: l.ast,
        stl: l.stl,
        blk: l.blk,
        tov: l.tov,
        fg3m: l.fg3m,
        fgm: l.fgm,
        fga: l.fga,
        ftm: l.ftm,
        fta: l.fta,
        fpts_yahoo: l.fpts_yahoo,
        fpts_espn: l.fpts_espn,
        fpts_sleeper: l.fpts_sleeper,
      })),
    });
  }

  // Compute 9-Cat Z-score baseline pool
  const pool =
    basePlayers.filter((p) => p.total_min >= 10).length >= 5
      ? basePlayers.filter((p) => p.total_min >= 10)
      : basePlayers;

  if (pool.length > 0) {
    const totFgm = pool.reduce((s, p) => s + p.fgm, 0);
    const totFga = pool.reduce((s, p) => s + p.fga, 0);
    const totFtm = pool.reduce((s, p) => s + p.ftm, 0);
    const totFta = pool.reduce((s, p) => s + p.fta, 0);
    const leagueFg = totFga > 0 ? totFgm / totFga : 0.47;
    const leagueFt = totFta > 0 ? totFtm / totFta : 0.78;

    const extractMetrics = (p: FantasyPlayerRoundSummary) => ({
      pts: p.pts / p.gp,
      reb: p.reb / p.gp,
      ast: p.ast / p.gp,
      stl: p.stl / p.gp,
      blk: p.blk / p.gp,
      fg3m: p.fg3m / p.gp,
      fgImpact: (p.fgm - p.fga * leagueFg) / p.gp,
      ftImpact: (p.ftm - p.fta * leagueFt) / p.gp,
      negTov: -(p.tov / p.gp),
    });

    const poolMetrics = pool.map(extractMetrics);
    const stats = {
      pts: meanStd(poolMetrics.map((m) => m.pts)),
      reb: meanStd(poolMetrics.map((m) => m.reb)),
      ast: meanStd(poolMetrics.map((m) => m.ast)),
      stl: meanStd(poolMetrics.map((m) => m.stl)),
      blk: meanStd(poolMetrics.map((m) => m.blk)),
      fg3m: meanStd(poolMetrics.map((m) => m.fg3m)),
      fgImpact: meanStd(poolMetrics.map((m) => m.fgImpact)),
      ftImpact: meanStd(poolMetrics.map((m) => m.ftImpact)),
      negTov: meanStd(poolMetrics.map((m) => m.negTov)),
    };

    const calcZ = (val: number, ms: { mean: number; std: number }) =>
      ms.std > 0 ? clampZ((val - ms.mean) / ms.std) : 0;

    for (const p of basePlayers) {
      const m = extractMetrics(p);
      const cat_z = {
        pts: calcZ(m.pts, stats.pts),
        reb: calcZ(m.reb, stats.reb),
        ast: calcZ(m.ast, stats.ast),
        stl: calcZ(m.stl, stats.stl),
        blk: calcZ(m.blk, stats.blk),
        fg3m: calcZ(m.fg3m, stats.fg3m),
        fg_pct: calcZ(m.fgImpact, stats.fgImpact),
        ft_pct: calcZ(m.ftImpact, stats.ftImpact),
        tov: calcZ(m.negTov, stats.negTov),
      };
      p.cat_z = cat_z;
      const sumZ =
        cat_z.pts +
        cat_z.reb +
        cat_z.ast +
        cat_z.stl +
        cat_z.blk +
        cat_z.fg3m +
        cat_z.fg_pct +
        cat_z.ft_pct +
        cat_z.tov;
      p.nine_cat_value = round2(sumZ / 9);
    }
  }

  return basePlayers.sort(
    (a, b) =>
      b.fpts_yahoo - a.fpts_yahoo ||
      b.pts - a.pts ||
      a.player_name.localeCompare(b.player_name),
  );
}

export function aggregateFantasySeason(
  rows: FantasySeasonStatRow[],
  teams: Team[],
  injuries: InjuryReport[],
): FantasySeasonPlayerSummary[] {
  const teamMap = new Map(teams.map((t) => [t.id, t]));
  const injByName = new Map<string, { status: InjuryStatus; detail: string }>();
  for (const inj of injuries) {
    if (!inj.player_name) continue;
    const key = normalizePlayerKeyName(inj.player_name);
    if (!injByName.has(key)) {
      injByName.set(key, { status: inj.status, detail: inj.injury_detail });
    }
  }

  const dedupedByName = new Map<string, FantasySeasonStatRow>();
  for (const r of rows) {
    const gp = Math.trunc(safeNum(r.gp));
    if (gp <= 0) continue;
    const normKey = normalizePlayerKeyName(r.player_name);
    const prev = dedupedByName.get(normKey);
    if (
      !prev ||
      (r.updated_at ?? "") > (prev.updated_at ?? "") ||
      ((r.updated_at ?? "") === (prev.updated_at ?? "") && r.player_key.startsWith("espn:"))
    ) {
      dedupedByName.set(normKey, r);
    }
  }

  const results: FantasySeasonPlayerSummary[] = [];

  for (const r of dedupedByName.values()) {
    const gp = Math.trunc(safeNum(r.gp));
    if (gp <= 0) continue;

    const totalMin = round1(safeNum(r.total_min));
    const avgMin =
      safeNum(r.avg_min) > 0 ? round1(safeNum(r.avg_min)) : round1(totalMin / gp);
    const pts = safeNum(r.pts);
    const reb = safeNum(r.reb);
    const ast = safeNum(r.ast);
    const stl = safeNum(r.stl);
    const blk = safeNum(r.blk);
    const tov = safeNum(r.tov);
    const fgm = safeNum(r.fgm);
    const fga = safeNum(r.fga);
    const fg3m = safeNum(r.fg3m);
    const fg3a = safeNum(r.fg3a);
    const ftm = safeNum(r.ftm);
    const fta = safeNum(r.fta);
    const dd = Math.trunc(safeNum(r.dd));
    const td = Math.trunc(safeNum(r.td));

    const fy = round1(safeNum(r.fpts_yahoo));
    const fe = round1(safeNum(r.fpts_espn));
    const fs = round1(safeNum(r.fpts_sleeper));
    const teamInfo = teamMap.get(r.team_id);
    const inj = injByName.get(normalizePlayerKeyName(r.player_name));

    results.push({
      player_key: r.player_key,
      player_id: r.player_id ?? null,
      player_name: r.player_name,
      team_id: r.team_id,
      team_color: teamInfo?.primary_color ?? "#3B82F6",
      position: r.position || "G/F",
      gp,
      avg_min: avgMin,
      total_min: totalMin,
      ppg: round1(pts / gp),
      rpg: round1(reb / gp),
      apg: round1(ast / gp),
      spg: round1(stl / gp),
      bpg: round1(blk / gp),
      tpg: round1(tov / gp),
      fg3pg: round1(fg3m / gp),
      pts,
      reb,
      ast,
      stl,
      blk,
      tov,
      fgm,
      fga,
      fg3m,
      fg3a,
      ftm,
      fta,
      fg_pct: fga > 0 ? round1((fgm / fga) * 100) : 0,
      ft_pct: fta > 0 ? round1((ftm / fta) * 100) : 0,
      dd,
      td,
      fpts_yahoo: fy,
      fpts_espn: fe,
      fpts_sleeper: fs,
      fpg_yahoo: round1(fy / gp),
      fpg_espn: round1(fe / gp),
      fpg_sleeper: round1(fs / gp),
      fpm_yahoo: totalMin > 0 ? round2(fy / totalMin) : 0,
      fpm_espn: totalMin > 0 ? round2(fe / totalMin) : 0,
      fpm_sleeper: totalMin > 0 ? round2(fs / totalMin) : 0,
      nine_cat_value: 0,
      cat_z: {
        pts: 0,
        reb: 0,
        ast: 0,
        stl: 0,
        blk: 0,
        fg3m: 0,
        fg_pct: 0,
        ft_pct: 0,
        tov: 0,
      },
      injury_status: inj?.status ?? null,
      injury_detail: inj?.detail ?? null,
    });
  }

  const qualified = results.filter((p) => p.gp >= 3 && p.avg_min >= 12);
  const pool = qualified.length >= 10 ? qualified : results;

  if (pool.length > 0) {
    const totFgm = pool.reduce((s, p) => s + p.fgm, 0);
    const totFga = pool.reduce((s, p) => s + p.fga, 0);
    const totFtm = pool.reduce((s, p) => s + p.ftm, 0);
    const totFta = pool.reduce((s, p) => s + p.fta, 0);
    const leagueFg = totFga > 0 ? totFgm / totFga : 0.47;
    const leagueFt = totFta > 0 ? totFtm / totFta : 0.78;

    const extractMetrics = (p: FantasySeasonPlayerSummary) => ({
      pts: p.pts / p.gp,
      reb: p.reb / p.gp,
      ast: p.ast / p.gp,
      stl: p.stl / p.gp,
      blk: p.blk / p.gp,
      fg3m: p.fg3m / p.gp,
      fgImpact: (p.fgm - p.fga * leagueFg) / p.gp,
      ftImpact: (p.ftm - p.fta * leagueFt) / p.gp,
      negTov: -(p.tov / p.gp),
    });

    const poolMetrics = pool.map(extractMetrics);
    const stats = {
      pts: meanStd(poolMetrics.map((m) => m.pts)),
      reb: meanStd(poolMetrics.map((m) => m.reb)),
      ast: meanStd(poolMetrics.map((m) => m.ast)),
      stl: meanStd(poolMetrics.map((m) => m.stl)),
      blk: meanStd(poolMetrics.map((m) => m.blk)),
      fg3m: meanStd(poolMetrics.map((m) => m.fg3m)),
      fgImpact: meanStd(poolMetrics.map((m) => m.fgImpact)),
      ftImpact: meanStd(poolMetrics.map((m) => m.ftImpact)),
      negTov: meanStd(poolMetrics.map((m) => m.negTov)),
    };

    const calcZ = (val: number, ms: { mean: number; std: number }) =>
      ms.std > 0 ? clampZ((val - ms.mean) / ms.std) : 0;

    for (const p of results) {
      const m = extractMetrics(p);
      const cat_z = {
        pts: calcZ(m.pts, stats.pts),
        reb: calcZ(m.reb, stats.reb),
        ast: calcZ(m.ast, stats.ast),
        stl: calcZ(m.stl, stats.stl),
        blk: calcZ(m.blk, stats.blk),
        fg3m: calcZ(m.fg3m, stats.fg3m),
        fg_pct: calcZ(m.fgImpact, stats.fgImpact),
        ft_pct: calcZ(m.ftImpact, stats.ftImpact),
        tov: calcZ(m.negTov, stats.negTov),
      };
      p.cat_z = cat_z;
      const sumZ =
        cat_z.pts +
        cat_z.reb +
        cat_z.ast +
        cat_z.stl +
        cat_z.blk +
        cat_z.fg3m +
        cat_z.fg_pct +
        cat_z.ft_pct +
        cat_z.tov;
      p.nine_cat_value = round2(sumZ / 9);
    }
  }

  return results.sort(
    (a, b) =>
      b.fpg_yahoo - a.fpg_yahoo ||
      b.ppg - a.ppg ||
      a.player_name.localeCompare(b.player_name),
  );
}
