import type { GameStatus, InjuryStatus } from "@/lib/types";

export function parseIntSafe(val: unknown, fallback = 0): number {
  if (typeof val === "number") {
    return Number.isFinite(val) ? Math.trunc(val) : fallback;
  }
  if (typeof val === "string") {
    const cleaned = val.trim().replace(/^\+/, "");
    if (!cleaned || cleaned === "--" || cleaned === "-") return fallback;
    const parsed = Number.parseInt(cleaned, 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

export function parseFloatSafe(val: unknown, fallback = 0): number {
  if (typeof val === "number") {
    return Number.isFinite(val) ? val : fallback;
  }
  if (typeof val === "string") {
    const cleaned = val.trim().replace(/^\+/, "");
    if (!cleaned || cleaned === "--" || cleaned === "-") return fallback;
    const parsed = Number.parseFloat(cleaned);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

export function parseMadeAttempted(val: unknown): { made: number; attempted: number } {
  if (typeof val !== "string" || !val.includes("-")) {
    return { made: 0, attempted: 0 };
  }
  const [m, a] = val.split("-");
  return {
    made: Math.max(0, parseIntSafe(m, 0)),
    attempted: Math.max(0, parseIntSafe(a, 0)),
  };
}

export function formatMinutes(raw: unknown): string {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return "00:00";
    const mins = Math.floor(raw);
    return `${String(mins).padStart(2, "0")}:00`;
  }
  if (typeof raw !== "string") return "00:00";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "--" || trimmed === "0") return "00:00";

  // ISO 8601 duration format from NBA Live CDN: "PT34M12.00S"
  const isoMatch = /^PT(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(trimmed);
  if (isoMatch) {
    const mins = parseIntSafe(isoMatch[1] ?? "0", 0);
    const secs = Math.floor(parseFloatSafe(isoMatch[2] ?? "0", 0));
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }

  if (trimmed.includes(":")) {
    const [m, s] = trimmed.split(":");
    return `${String(parseIntSafe(m, 0)).padStart(2, "0")}:${String(parseIntSafe(s, 0)).padStart(2, "0")}`;
  }

  const whole = parseIntSafe(trimmed, 0);
  return `${String(Math.max(0, whole)).padStart(2, "0")}:00`;
}

export function computeTrueShootingPct(pts: number, fga: number, fta: number): number {
  const safePts = Number.isFinite(pts) ? pts : 0;
  const safeFga = Number.isFinite(fga) ? fga : 0;
  const safeFta = Number.isFinite(fta) ? fta : 0;
  const denom = 2 * (safeFga + 0.44 * safeFta);
  if (denom <= 0) return 0;
  return Number(((safePts / denom) * 100).toFixed(2));
}

export function parseClockSeconds(clock: string | null | undefined): number {
  if (!clock) return 720;
  const trimmed = clock.trim();
  if (!trimmed) return 720;

  // ISO duration PT04M32.00S
  const isoMatch = /^PT(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(trimmed);
  if (isoMatch) {
    const mins = parseIntSafe(isoMatch[1] ?? "0", 0);
    const secs = parseFloatSafe(isoMatch[2] ?? "0", 0);
    return mins * 60 + secs;
  }

  if (trimmed.includes(":")) {
    const [m, s] = trimmed.split(":");
    return parseIntSafe(m, 0) * 60 + parseFloatSafe(s, 0);
  }

  // Sub-minute clock e.g. "45.2" or "0.0"
  const secOnly = parseFloatSafe(trimmed, 720);
  return Number.isFinite(secOnly) ? secOnly : 720;
}

export function normalizeNbaClock(clock: string | null | undefined): string {
  if (!clock) return "12:00";
  const trimmed = clock.trim();
  const isoMatch = /^PT(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i.exec(trimmed);
  if (isoMatch) {
    const mins = parseIntSafe(isoMatch[1] ?? "0", 0);
    const secs = Math.floor(parseFloatSafe(isoMatch[2] ?? "0", 0));
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return trimmed.slice(0, 10);
}

export function computeIsClutch(
  status: GameStatus,
  period: number,
  gameClock: string,
  awayScore: number,
  homeScore: number,
): boolean {
  if (status !== "LIVE") return false;
  if (period < 4) return false;
  if (parseClockSeconds(gameClock) > 300) return false;
  return Math.abs(homeScore - awayScore) <= 5;
}

export function normalizeInjuryStatus(raw: string | null | undefined): InjuryStatus {
  const s = (raw ?? "").trim().toUpperCase();
  if (s.includes("OUT") || s.includes("SUSP")) return "OUT";
  if (s.includes("DOUBT")) return "DOUBTFUL";
  if (s.includes("QUEST") || s.includes("GTD") || s.includes("DAY-TO-DAY")) return "QUESTIONABLE";
  if (s.includes("PROB")) return "PROBABLE";
  if (s.includes("AVAIL")) return "AVAILABLE";
  return "QUESTIONABLE";
}
