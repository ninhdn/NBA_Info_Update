import { extractText } from "unpdf";
import { NBA_TEAMS, normalizeTeamCode } from "@/lib/data/nba-teams";
import { getRepo } from "@/lib/db";
import type { CourtWireRepository } from "@/lib/db/repository";
import { executeWithCircuitBreaker } from "@/lib/ingest/circuit-breaker";
import { fetchBufferWithHeaders, fetchJsonWithHeaders, fetchWithHeaders } from "@/lib/ingest/http";
import { normalizeInjuryStatus } from "@/lib/ingest/stats";
import type { InjuryReport, InjuryStatus, Player } from "@/lib/types";

interface ParsedInjuryEntry {
  reportDate: string;
  teamId: string;
  playerName: string;
  status: InjuryStatus;
  injuryDetail: string;
  sourceName: string;
  sourceUrl: string | null;
  clinicalNote?: string;
  structLabel?: string;
  espnPlayerUrl?: string | null;
  isTwoWay?: boolean;
  returnDate?: string;
}

interface EspnInjuriesResponse {
  injuries?: Array<{
    displayName?: string;
    injuries?: Array<{
      status?: string;
      date?: string;
      shortComment?: string;
      longComment?: string;
      athlete?: {
        id?: string;
        displayName?: string;
        jersey?: string;
        position?: { abbreviation?: string };
        links?: Array<{ rel?: string[]; href?: string }>;
        team?: {
          links?: Array<{ rel?: string[]; href?: string }>;
        };
        notes?: {
          items?: Array<{
            headline?: string;
            text?: string;
            source?: string;
          }>;
        };
      };
      details?: {
        type?: string;
        detail?: string;
        side?: string;
        returnDate?: string;
      };
    }>;
  }>;
}

const TEAM_NAMES_SORTED = [...NBA_TEAMS].sort((a, b) => b.full_name.length - a.full_name.length);

function canonicalNameKeys(name: string): string[] {
  const norm = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!norm) return [];
  const keys = [norm];
  const parts = norm.split(" ");
  if (parts.length === 2) {
    keys.push(`${parts[1]} ${parts[0]}`);
  }
  return keys;
}

function truncateAtWord(text: string, maxLen: number): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  const safe = lastSpace > Math.floor(maxLen * 0.55) ? cut.slice(0, lastSpace) : cut;
  return `${safe.replace(/[,:;—–-]+$/, "").trim()}...`;
}

function pickClinicalNote(
  shortComment?: string,
  longComment?: string,
  noteHeadline?: string,
): string {
  const base = (shortComment || noteHeadline || "").trim().replace(/\s+/g, " ");
  const longSentences = (longComment || "")
    .trim()
    .replace(/\s+/g, " ")
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(
      (s) =>
        s.length > 12 &&
        !/\bfantasy\b/i.test(s) &&
        (!base || !base.toLowerCase().includes(s.toLowerCase().slice(0, 32))),
    );

  if (!base) {
    return truncateAtWord(longSentences.slice(0, 2).join(" "), 260);
  }
  const hasRichDetail =
    base.length >= 115 &&
    /(surgery|tear|rupture|fracture|re-evaluated|weeks|months|season|indefinitely|diagnosed|undergo|underwent)/i.test(
      base,
    );
  if (!hasRichDetail && longSentences.length > 0) {
    return truncateAtWord(`${base} ${longSentences[0]}`, 280);
  }
  return truncateAtWord(base, 260);
}

function clarifyPdfReason(
  rawReason: string,
  status: InjuryStatus,
): { label: string; isNonInjury: boolean } {
  const cleaned = rawReason.trim().replace(/\s+/g, " ");
  if (!cleaned || cleaned === "-" || cleaned === "--" || /^injury\/illness\s*[-–—]?\s*$/i.test(cleaned)) {
    if (status === "AVAILABLE") {
      return { label: "Cleared to play (Official NBA Injury Report)", isNonInjury: true };
    }
    return { label: "Undisclosed Injury/Illness (Official NBA Injury Report)", isNonInjury: false };
  }
  if (/^G League\s*-\s*Two-Way$/i.test(cleaned)) {
    return {
      label: "G League - Two-Way (Non-injury: assigned to G League affiliate)",
      isNonInjury: true,
    };
  }
  if (/^G League\s*-\s*On Assignment$/i.test(cleaned)) {
    return {
      label: "G League - On Assignment (Non-injury: assigned to G League affiliate)",
      isNonInjury: true,
    };
  }
  if (/^Personal(?:\s+Reasons)?$/i.test(cleaned)) {
    return {
      label: "Personal Reasons (Non-injury absence, Official NBA Report)",
      isNonInjury: true,
    };
  }
  if (/^Not With Team$/i.test(cleaned)) {
    return {
      label: "Not With Team (Non-injury absence, Official NBA Report)",
      isNonInjury: true,
    };
  }
  if (/^Rest$/i.test(cleaned)) {
    return {
      label: "Rest / Load Management (Official NBA Report)",
      isNonInjury: true,
    };
  }
  const stripped = cleaned.replace(/^Injury\/Illness\s*-\s*/i, "").trim();
  return {
    label: stripped || "Undisclosed Injury/Illness (Official NBA Injury Report)",
    isNonInjury: false,
  };
}

function toIsoDateFromUsDate(mmddyyyy: string): string {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(mmddyyyy.trim());
  if (!m) return new Date().toISOString().slice(0, 10);
  return `${m[3]}-${m[1]}-${m[2]}`;
}

function flipLastFirst(rawName: string): string {
  const cleaned = rawName.trim().replace(/\s+/g, " ");
  if (!cleaned.includes(",")) return cleaned;
  const idx = cleaned.indexOf(",");
  const last = cleaned.slice(0, idx).trim();
  const first = cleaned.slice(idx + 1).trim();
  return `${first} ${last}`.trim();
}

export function parseOfficialInjuryPdfText(pages: string[], pdfUrl?: string): ParsedInjuryEntry[] {
  const entries: ParsedInjuryEntry[] = [];
  let currentDate = new Date().toISOString().slice(0, 10);
  let currentTeamId = "";
  let lastEntry: ParsedInjuryEntry | null = null;

  for (const pageText of pages) {
    const lines = pageText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    for (const rawLine of lines) {
      if (
        /^Injury Report:/i.test(rawLine) ||
        /^Page \d+ of \d+$/i.test(rawLine) ||
        /^Game Date\s+Game Time/i.test(rawLine)
      ) {
        continue;
      }

      let line = rawLine;

      // Optional leading date: MM/DD/YYYY
      const dateMatch = /^(\d{2}\/\d{2}\/\d{4})\s+/.exec(line);
      if (dateMatch) {
        currentDate = toIsoDateFromUsDate(dateMatch[1]);
        line = line.slice(dateMatch[0].length);
      }

      // Optional leading time: 07:00 (ET)
      const timeMatch = /^(\d{2}:\d{2}\s*\(ET\))\s+/.exec(line);
      if (timeMatch) {
        line = line.slice(timeMatch[0].length);
      }

      // Optional leading matchup: PHI@ATL
      const matchupMatch = /^([A-Z]{2,3}@[A-Z]{2,3})\s+/.exec(line);
      if (matchupMatch) {
        line = line.slice(matchupMatch[0].length);
      }

      // Optional leading team full name
      for (const team of TEAM_NAMES_SORTED) {
        if (line.startsWith(`${team.full_name} `) || line === team.full_name) {
          currentTeamId = team.id;
          line = line.slice(team.full_name.length).trim();
          lastEntry = null;
          break;
        }
      }

      if (!line || /^NOT YET SUBMITTED$/i.test(line)) {
        lastEntry = null;
        continue;
      }

      const playerMatch =
        /^([A-Za-zÀ-ÖØ-öø-ÿ'.\- ]+?,\s*[A-Za-zÀ-ÖØ-öø-ÿ'.\- ]+?)\s+(Out|Doubtful|Questionable|Probable|Available)\b\s*(.*)$/.exec(
          line,
        );

      if (playerMatch && currentTeamId) {
        const playerName = flipLastFirst(playerMatch[1]);
        const status = normalizeInjuryStatus(playerMatch[2]);
        const reason = (playerMatch[3] || "Injury/Illness").trim();
        const entry: ParsedInjuryEntry = {
          reportDate: currentDate,
          teamId: currentTeamId,
          playerName,
          status,
          injuryDetail: reason,
          sourceName: "NBA Official PDF",
          sourceUrl: pdfUrl ?? null,
          isTwoWay: /two-way/i.test(reason),
        };
        entries.push(entry);
        lastEntry = entry;
      } else if (lastEntry) {
        // Wrapped continuation line of the previous player's reason
        lastEntry.injuryDetail = `${lastEntry.injuryDetail} ${line}`.trim();
        if (/two-way/i.test(line)) {
          lastEntry.isTwoWay = true;
        }
      }
    }
  }

  return entries;
}

async function findLatestOfficialPdfUrl(): Promise<string> {
  const seasonSlugs = [
    "https://official.nba.com/nba-injury-report-2026-27-season/",
    "https://official.nba.com/nba-injury-report-2025-26-season/",
  ];

  for (const pageUrl of seasonSlugs) {
    try {
      const res = await fetchWithHeaders(pageUrl, {
        headers: {
          Accept: "text/html,application/xhtml+xml,*/*",
          Referer: "https://official.nba.com/",
          Origin: "https://official.nba.com",
        },
      });
      const html = await res.text();
      const matches = html.match(
        /https:\/\/ak-static\.cms\.nba\.com\/referee\/injury\/Injury-Report_[^"'<>\s]+\.pdf/g,
      );
      if (matches && matches.length > 0) {
        return matches[matches.length - 1];
      }
    } catch {
      // Try next season URL
    }
  }

  // Fallback direct timestamp URL construction (ET)
  const nowEt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hour12: true,
  }).formatToParts(new Date());
  const part = (t: string) => nowEt.find((p) => p.type === t)?.value ?? "";
  const dateStr = `${part("year")}-${part("month")}-${part("day")}`;
  const hourStr = part("hour");
  const dayPeriod = part("dayPeriod").toUpperCase() || "AM";
  return `https://ak-static.cms.nba.com/referee/injury/Injury-Report_${dateStr}_${hourStr}${dayPeriod}.pdf`;
}

function formatLongTermInjuryDetail(
  rawDetail: string,
  status: InjuryStatus,
  reportDate: string,
  returnDate?: string,
  isNonInjury = false,
): string {
  const clean = rawDetail.replace(/^\[(?:OUT FOR SEASON|LONG-TERM|Est\. Return:[^\]]+)\]\s*/i, "").trim();
  if (isNonInjury) {
    return clean;
  }
  const ret = returnDate && /^\d{4}-\d{2}-\d{2}$/.test(returnDate) ? returnDate : undefined;

  const isSeasonEnding =
    (ret !== undefined && ret >= "2027-05-01") ||
    /season-ending|miss the (?:2026-27|rest of the) season|out for (?:the )?season/i.test(clean);

  const nowMs = Date.now();
  const retDiffDays = ret ? (Date.parse(ret) - nowMs) / 86400_000 : 0;
  const ageDays = reportDate ? (nowMs - Date.parse(reportDate)) / 86400_000 : 0;

  const isLongTerm =
    isSeasonEnding ||
    retDiffDays >= 14 ||
    (status === "OUT" && ageDays >= 10) ||
    /surgery|torn acl|achilles|fracture|meniscus|labrum|rotator cuff|plantar plate|months|4-6 weeks|four to six|6-to-8|8-10 weeks|four weeks/i.test(
      clean,
    );

  if (isSeasonEnding) {
    return `[OUT FOR SEASON${ret ? ` | Est. Return: ${ret}` : ""}] ${clean}`;
  }
  if (isLongTerm) {
    return `[LONG-TERM${ret ? ` | Est. Return: ${ret}` : ""}] ${clean}`;
  }
  if (ret) {
    return `[Est. Return: ${ret}] ${clean}`;
  }
  return clean;
}

function getEasternDateOffset(daysOffset: number): string {
  const dt = new Date(Date.now() + daysOffset * 86400_000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(dt);
}

async function fetchRecentHistoricalPdfEntries(): Promise<ParsedInjuryEntry[]> {
  const collected: ParsedInjuryEntry[] = [];
  const offsets = [-1, -2];
  await Promise.allSettled(
    offsets.map(async (offset) => {
      const ymd = getEasternDateOffset(offset);
      const url = `https://ak-static.cms.nba.com/referee/injury/Injury-Report_${ymd}_08_00PM.pdf`;
      try {
        const bytes = await fetchBufferWithHeaders(url, { timeoutMs: 4500 });
        const extracted = await extractText(bytes, { mergePages: false });
        const pages = Array.isArray(extracted.text) ? extracted.text : [String(extracted.text)];
        collected.push(...parseOfficialInjuryPdfText(pages, url));
      } catch {
        // Historical PDF may not exist for off-days
      }
    }),
  );
  return collected;
}

async function fetchEspnLeagueInjuries(): Promise<ParsedInjuryEntry[]> {
  const payload = await fetchJsonWithHeaders<EspnInjuriesResponse>(
    "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries",
  );
  const entries: ParsedInjuryEntry[] = [];
  const today = new Date().toISOString().slice(0, 10);

  for (const teamGroup of payload.injuries ?? []) {
    const teamId = normalizeTeamCode(teamGroup.displayName);
    if (!teamId) continue;
    for (const inj of teamGroup.injuries ?? []) {
      const playerName = inj.athlete?.displayName?.trim();
      if (!playerName) continue;
      const reportDate = inj.date ? inj.date.slice(0, 10) : today;
      const status = normalizeInjuryStatus(inj.status);
      const returnDate = inj.details?.returnDate?.slice(0, 10);

      const espnPlayerUrl =
        inj.athlete?.links?.find((l) => l.rel?.includes("playercard") && l.href)?.href ||
        inj.athlete?.links?.find((l) => l.href?.includes("/nba/player/"))?.href ||
        inj.athlete?.team?.links?.find((l) => l.rel?.includes("injuries") && l.href)?.href ||
        "https://www.espn.com/nba/injuries";

      const structLabel = [inj.details?.side, inj.details?.type, inj.details?.detail]
        .filter(Boolean)
        .join(" ")
        .trim();
      const clinicalNote = pickClinicalNote(
        inj.shortComment,
        inj.longComment,
        inj.athlete?.notes?.items?.[0]?.headline,
      );

      let rawDetail = clinicalNote || structLabel || "Undisclosed Injury/Illness (ESPN Report)";
      if (
        structLabel &&
        clinicalNote &&
        !clinicalNote.toLowerCase().startsWith(structLabel.toLowerCase())
      ) {
        rawDetail = `${structLabel} — ${clinicalNote}`;
      }

      entries.push({
        reportDate,
        teamId,
        playerName,
        status,
        returnDate,
        structLabel: structLabel || undefined,
        clinicalNote: clinicalNote || undefined,
        injuryDetail: formatLongTermInjuryDetail(rawDetail, status, reportDate, returnDate),
        sourceName: "ESPN Injury API",
        sourceUrl: espnPlayerUrl,
        espnPlayerUrl,
      });
    }
  }
  return entries;
}

let lastPdfUrlCache: string | null = null;

export function getLatestInjuryPdfUrl(): string | null {
  return lastPdfUrlCache;
}

async function hashInjuryEntries(entries: ParsedInjuryEntry[]): Promise<string> {
  const canonical = entries
    .map((e) => [
      e.teamId,
      e.playerName.trim().toLowerCase(),
      e.reportDate,
      e.status,
      e.injuryDetail,
      e.sourceName,
      e.isTwoWay ? 1 : 0,
    ])
    .sort((a, b) => {
      const ka = `${a[0]}|${a[1]}|${a[2]}|${a[3]}|${a[4]}`;
      const kb = `${b[0]}|${b[1]}|${b[2]}|${b[3]}|${b[4]}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  const encoded = new TextEncoder().encode(JSON.stringify(canonical));
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function ingestInjuries(repo: CourtWireRepository = getRepo()): Promise<{
  officialCount: number;
  espnCount: number;
  pdfUrl: string | null;
  provider: "PRIMARY" | "FALLBACK";
  latencyMs: number;
  reports: InjuryReport[];
}> {
  const result = await executeWithCircuitBreaker<{
    entries: ParsedInjuryEntry[];
    pdfUrl: string | null;
  }>({
    workerName: "injuries_pdf",
    repo,
    primary: async () => {
      const pdfUrl = await findLatestOfficialPdfUrl();
      lastPdfUrlCache = pdfUrl;
      const [todayBytes, historicalEntries] = await Promise.all([
        fetchBufferWithHeaders(pdfUrl),
        fetchRecentHistoricalPdfEntries(),
      ]);
      const extracted = await extractText(todayBytes, { mergePages: false });
      const pages = Array.isArray(extracted.text) ? extracted.text : [String(extracted.text)];
      const todayEntries = parseOfficialInjuryPdfText(pages, pdfUrl);

      const seenPdfKeys = new Set<string>();
      for (const e of todayEntries) {
        for (const k of canonicalNameKeys(e.playerName)) {
          seenPdfKeys.add(`${e.teamId}:${k}`);
        }
      }
      const mergedPdf = [...todayEntries];
      for (const h of historicalEntries) {
        const keys = canonicalNameKeys(h.playerName);
        const already = keys.some((k) => seenPdfKeys.has(`${h.teamId}:${k}`));
        if (!already) {
          for (const k of keys) seenPdfKeys.add(`${h.teamId}:${k}`);
          mergedPdf.push(h);
        }
      }
      return { entries: mergedPdf, pdfUrl };
    },
    fallback: async () => {
      const entries = await fetchEspnLeagueInjuries();
      return { entries, pdfUrl: null };
    },
    validate: (data) => Array.isArray(data.entries) && data.entries.length > 0,
  });

  let espnSupplementary: ParsedInjuryEntry[] = [];
  if (result.provider === "PRIMARY") {
    try {
      espnSupplementary = await fetchEspnLeagueInjuries();
    } catch {
      espnSupplementary = [];
    }
  }

  const espnByKey = new Map<string, ParsedInjuryEntry>();
  for (const e of espnSupplementary) {
    for (const k of canonicalNameKeys(e.playerName)) {
      espnByKey.set(`${e.teamId}:${k}`, e);
      if (!espnByKey.has(k)) espnByKey.set(k, e);
    }
  }

  const mergedEntries: ParsedInjuryEntry[] = [];
  const pdfPlayerKeys = new Set<string>();

  for (const e of result.data.entries) {
    const nameKeys = canonicalNameKeys(e.playerName);
    for (const k of nameKeys) {
      pdfPlayerKeys.add(`${e.teamId}:${k}`);
      pdfPlayerKeys.add(k);
    }

    let espnMatch: ParsedInjuryEntry | undefined;
    for (const k of nameKeys) {
      espnMatch = espnByKey.get(`${e.teamId}:${k}`);
      if (espnMatch) break;
    }
    if (!espnMatch) {
      for (const k of nameKeys) {
        espnMatch = espnByKey.get(k);
        if (espnMatch) break;
      }
    }

    const { label: pdfLabel, isNonInjury } = clarifyPdfReason(e.injuryDetail, e.status);
    const hasContradictoryAvailableNote =
      isNonInjury &&
      /\bis available\b|\bwill suit up\b|\bavailable to play\b/i.test(
        espnMatch?.clinicalNote ?? "",
      );
    const validEspn = hasContradictoryAvailableNote ? undefined : espnMatch;

    let combinedDetail = pdfLabel;
    if (validEspn?.clinicalNote) {
      const baseLabel =
        pdfLabel.startsWith("Undisclosed") && validEspn.structLabel
          ? validEspn.structLabel
          : pdfLabel;
      combinedDetail = validEspn.clinicalNote.toLowerCase().startsWith(baseLabel.toLowerCase())
        ? validEspn.clinicalNote
        : `${baseLabel} — ${validEspn.clinicalNote}`;
    }

    const enrichedDetail = formatLongTermInjuryDetail(
      combinedDetail,
      e.status,
      validEspn?.reportDate ?? e.reportDate,
      validEspn?.returnDate,
      isNonInjury && !validEspn?.clinicalNote,
    );

    mergedEntries.push({
      ...e,
      injuryDetail: enrichedDetail,
      sourceUrl: validEspn?.espnPlayerUrl ?? e.sourceUrl ?? result.data.pdfUrl ?? null,
    });
  }

  for (const e of espnSupplementary) {
    const nameKeys = canonicalNameKeys(e.playerName);
    const matched = nameKeys.some(
      (k) => pdfPlayerKeys.has(`${e.teamId}:${k}`) || pdfPlayerKeys.has(k),
    );
    if (!matched) {
      mergedEntries.push(e);
    }
  }

  const currentHash = await hashInjuryEntries(mergedEntries);
  const savedHash = await repo
    .getSyncState<{ hash?: string }>("injuries:last_hash")
    .catch(() => null);
  if (mergedEntries.length > 0 && savedHash?.hash === currentHash) {
    const existingReports = await repo.getInjuries({ limit: 500 });
    if (existingReports.length > 0) {
      return {
        officialCount: result.data.entries.length,
        espnCount: espnSupplementary.length,
        pdfUrl: result.data.pdfUrl,
        provider: result.provider,
        latencyMs: result.latencyMs,
        reports: existingReports,
      };
    }
  }

  const allPlayers = await repo.getAllPlayers();
  const byTeamAndName = new Map<string, Player>();
  const byName = new Map<string, Player>();
  const registerPlayer = (p: Player) => {
    const normName = p.full_name.trim().toLowerCase();
    if (p.team_id) byTeamAndName.set(`${p.team_id}:${normName}`, p);
    if (!byName.has(normName)) byName.set(normName, p);
  };
  for (const p of allPlayers) registerPlayer(p);

  const upserts = [];
  for (const e of mergedEntries) {
    const trimmedName = e.playerName.trim();
    const normName = trimmedName.toLowerCase();
    const matched = byTeamAndName.get(`${e.teamId}:${normName}`) ?? byName.get(normName);
    let player: Player;
    if (
      !matched ||
      matched.team_id !== e.teamId ||
      matched.full_name !== trimmedName ||
      (Boolean(e.isTwoWay) && !matched.is_two_way)
    ) {
      player = await repo.upsertPlayer({
        team_id: e.teamId,
        full_name: e.playerName,
        is_two_way: e.isTwoWay,
      });
      registerPlayer(player);
    } else {
      player = matched;
    }

    upserts.push({
      player_id: player.id,
      team_id: e.teamId,
      report_date: e.reportDate,
      status: e.status,
      injury_detail: e.injuryDetail,
      source_name: e.sourceName,
      source_url: e.sourceUrl ?? null,
    });
  }

  await repo.upsertInjuryReports(upserts);
  if (mergedEntries.length > 0) {
    await repo
      .setSyncState("injuries:last_hash", {
        hash: currentHash,
        count: mergedEntries.length,
        updatedAt: new Date().toISOString(),
      })
      .catch(() => null);
  }

  return {
    officialCount: result.data.entries.length,
    espnCount: espnSupplementary.length,
    pdfUrl: result.data.pdfUrl,
    provider: result.provider,
    latencyMs: result.latencyMs,
    reports: await repo.getInjuries({ limit: 500 }),
  };
}
