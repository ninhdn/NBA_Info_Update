import crypto from "node:crypto";
import { GoogleGenAI, Type } from "@google/genai";
import { getEnvVar } from "@/lib/cloudflare/env";
import { NBA_TEAMS, normalizeTeamCode } from "@/lib/data/nba-teams";
import { getRepo } from "@/lib/db";
import type { CourtWireRepository } from "@/lib/db/repository";
import type { Player, WireCategory, WireItem } from "@/lib/types";

export interface ProcessWireResult {
  item: WireItem;
  deduplicated: boolean;
  incremented: boolean;
  eventSignature: string;
  usedGemini: boolean;
}

const KNOWN_PLAYERS = [
  "Luka Doncic",
  "LeBron James",
  "Stephen Curry",
  "Kevin Durant",
  "Nikola Jokic",
  "Giannis Antetokounmpo",
  "Joel Embiid",
  "Jayson Tatum",
  "Jaylen Brown",
  "Shai Gilgeous-Alexander",
  "Anthony Davis",
  "Victor Wembanyama",
  "Anthony Edwards",
  "Jalen Brunson",
  "Jimmy Butler",
  "Damian Lillard",
  "Devin Booker",
  "Kawhi Leonard",
  "Paul George",
  "Kyrie Irving",
  "Ja Morant",
  "Zion Williamson",
  "Trae Young",
  "Donovan Mitchell",
  "Tyrese Haliburton",
  "Paolo Banchero",
  "Cade Cunningham",
  "Jalen Green",
  "Karl-Anthony Towns",
  "LaMelo Ball",
  "De'Aaron Fox",
  "Domantas Sabonis",
  "Bam Adebayo",
  "Chet Holmgren",
  "Cooper Flagg",
  "AJ Dybantsa",
  "CJ McCollum",
  "Tobias Harris",
  "Dereck Lively II",
];

const BODY_PART_MAP: Array<[RegExp, string]> = [
  [/\bwrist\b/i, "WRIST"],
  [/\bankle\b/i, "ANKLE"],
  [/\bknee\b/i, "KNEE"],
  [/\bhamstring\b/i, "HAMSTRING"],
  [/\bcalf\b/i, "CALF"],
  [/\bback\b|\blumbar\b/i, "BACK"],
  [/\bshoulder\b/i, "SHOULDER"],
  [/\bfoot\b|\bplantar\b|\btoe\b/i, "FOOT"],
  [/\bgroin\b/i, "GROIN"],
  [/\bhip\b/i, "HIP"],
  [/\bachilles\b/i, "ACHILLES"],
  [/\bconcussion\b/i, "CONCUSSION"],
  [/\billness\b|\bflu\b/i, "ILLNESS"],
  [/\bacl\b/i, "ACL"],
];

const TEAM_TOKEN_REGEX = new RegExp(
  `\\b(${NBA_TEAMS.map((t) => t.id).join("|")}|GS|NO|NY|SA|UTAH|WSH|PHO|BRK|CHO)\\b`,
  "g",
);

function extractTeams(text: string): string[] {
  const found = new Set<string>();
  const upperMatches = text.match(TEAM_TOKEN_REGEX) ?? [];
  for (const m of upperMatches) {
    const code = normalizeTeamCode(m);
    if (code) found.add(code);
  }
  const lower = text.toLowerCase();
  for (const t of NBA_TEAMS) {
    const nickname = t.full_name.split(" ").pop()?.toLowerCase() ?? "";
    if (
      lower.includes(t.full_name.toLowerCase()) ||
      (nickname.length >= 4 && new RegExp(`\\b${nickname}\\b`, "i").test(text))
    ) {
      found.add(t.id);
    }
  }
  return Array.from(found).sort();
}

function extractPlayerName(text: string, dbPlayers: string[]): string | null {
  const lower = text.toLowerCase();
  for (const name of [...KNOWN_PLAYERS, ...dbPlayers]) {
    if (name.length >= 5 && lower.includes(name.toLowerCase())) {
      return name;
    }
  }
  // Heuristic capitalized two-word name excluding team/common news prefixes
  const matches = text.match(/\b([A-Z][a-z'’.-]+(?:\s+(?:II|III|Jr\.))?\s+[A-Z][a-z'’.-]+)\b/g);
  if (matches) {
    const stopPrefixes = new Set([
      "New Orleans",
      "New York",
      "Los Angeles",
      "Golden State",
      "San Antonio",
      "Oklahoma City",
      "Portland Trail",
      "Minnesota Timberwolves",
      "Cleveland Cavaliers",
      "Philadelphia 76ers",
      "Dallas Mavericks",
      "Phoenix Suns",
      "Brooklyn Nets",
      "Atlanta Hawks",
      "Boston Celtics",
      "Miami Heat",
      "Chicago Bulls",
      "Indiana Pacers",
      "Milwaukee Bucks",
      "Memphis Grizzlies",
      "Houston Rockets",
      "Denver Nuggets",
      "Utah Jazz",
      "Toronto Raptors",
      "Charlotte Hornets",
      "Orlando Magic",
      "Detroit Pistons",
      "Sacramento Kings",
      "Washington Wizards",
      "Two Way",
      "Mid Level",
      "First Apron",
      "Second Apron",
      "Game Time",
      "Pick Swap",
    ]);
    for (const m of matches) {
      if (!stopPrefixes.has(m)) return m;
    }
  }
  return null;
}

function truncateAtWord(text: string, maxLen: number): string {
  const clean = text.trim().replace(/\s+/g, " ");
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(" ");
  const safe = lastSpace > Math.floor(maxLen * 0.55) ? cut.slice(0, lastSpace) : cut;
  return `${safe.replace(/[,:;—–-]+$/, "").trim()}...`;
}

function classifyDeterministic(
  rawText: string,
  teams: string[],
  playerName: string | null,
  eventDate: string,
  headlineHint?: string,
): {
  category: WireCategory;
  priority_badge: string;
  event_signature: string;
  headline_vi: string;
  summary_vi: string;
} {
  const t = rawText.trim();
  const lower = t.toLowerCase();
  const teamTag = teams.length > 0 ? teams.join("_") : "NBA";
  const playerKey = playerName ? playerName.toUpperCase().replace(/[^A-Z0-9]+/g, "_") : null;

  const isWaiver = /\b(waive|waived|waiver|buyout|bought out|released|stretch provision|waive-and-stretch)\b/i.test(lower);
  const isTrade =
    /\b(trade|traded|trading|deal|acquire|acquired|received|swap|pick swap|package|shopped|discussing|talks)\b/i.test(
      lower,
    ) && !/\bfree agent\b/i.test(lower);
  const isSigning =
    /\b(sign|signed|signing|extension|10-day|re-sign|agreed to|mle|mid-level)\b/i.test(lower) ||
    (/\b(contract|two-way)\b/i.test(lower) &&
      !/\b(injury|sprain|strain|out|doubtful|questionable|gtd|soreness)\b/i.test(lower));
  const isInjury =
    !/\binjury-plagued\b/i.test(lower) &&
    /\b(injury|injured|ruled out|listed as out|is out|will be out|out indefinitely|out for (?:the )?season|out for \w+'s game|doubtful|questionable|probable|gtd|game-time decision|sprain|strain|fracture|surgery|soreness|achilles|hamstring|wrist|ankle|knee|calf|concussion|meniscus|acl|mcl|rehab|sidelined|late scratch|injury update|injury report)\b/i.test(
      lower,
    );

  if (isTrade) {
    const isCompleted = /\b(traded to|acquired|received|finalized|completed|agreed to trade|sending)\b/i.test(
      lower,
    );
    const action = isCompleted ? "TRADE_COMPLETED" : "TRADE_TALKS";
    const subject = teams.length >= 2 ? teams.join("_") : playerKey || teamTag;
    const sig = `${eventDate}:${subject}:${action}`;
    const hasPickSwap = /pick swap/i.test(lower);
    const hasApron = /apron/i.test(lower);

    const headline = isCompleted
      ? `${playerName ? `${playerName}: ` : ""}Chốt thương vụ Trade ${teams.join(" - ") || "NBA"}`
      : `Đàm phán Trade ${teams.join(" / ") || playerName || "NBA"} tăng nhiệt`;
    const termNote = hasPickSwap
      ? "Gói trao đổi có đính kèm điều khoản Pick Swap."
      : hasApron
        ? "Các bên đang cân đối quỹ lương theo ngưỡng First/Second Apron."
        : "Các bên đang hoàn tất cân bằng quỹ lương theo CBA.";
    const summary = `${truncateAtWord(t, 165)} ${termNote}`.trim();

    return {
      category: "TRADE",
      priority_badge: isCompleted ? "OFFICIAL TRADE" : "TRADE INTEL",
      event_signature: sig,
      headline_vi: headline,
      summary_vi: summary,
    };
  }

  if (isWaiver) {
    const isBuyout = /buyout|bought out/i.test(lower);
    const sig = `${eventDate}:${playerKey || teamTag}:${isBuyout ? "BUYOUT" : "WAIVER"}`;
    return {
      category: "WAIVER",
      priority_badge: isBuyout ? "BUYOUT" : "WAIVER WIRE",
      event_signature: sig,
      headline_vi: `${playerName || teamTag} hoàn tất thủ tục ${isBuyout ? "Buyout" : "Waiver"}`,
      summary_vi: `${playerName || "Cầu thủ"} rời danh sách thi đấu hiện tại qua diện ${isBuyout ? "Buyout" : "Waiver"}. ${truncateAtWord(t, 130)}`,
    };
  }

  if (isSigning) {
    const isTwoWay = /two-way/i.test(lower);
    const isMle = /mid-level|mle/i.test(lower);
    const isExtension = /extension/i.test(lower);
    const action = isTwoWay
      ? "TWO_WAY_SIGNING"
      : isExtension
        ? "EXTENSION"
        : "SIGNING";
    const sig = `${eventDate}:${playerKey || teamTag}:${action}`;
    const term = isTwoWay
      ? "Two-Way Contract"
      : isMle
        ? "Mid-Level Exception"
        : isExtension
          ? "gia hạn hợp đồng"
          : "hợp đồng mới";
    return {
      category: "SIGNING",
      priority_badge: isTwoWay ? "TWO-WAY" : isExtension ? "EXTENSION" : "SIGNING",
      event_signature: sig,
      headline_vi: `${teams[0] || "NBA"} chốt ${term} với ${playerName || "tân binh"}`,
      summary_vi: `Thỏa thuận ${term} vừa được xác nhận nhằm bổ sung chiều sâu đội hình. ${truncateAtWord(t, 130)}`,
    };
  }

  if (isInjury) {
    let body = "INJURY";
    for (const [rx, label] of BODY_PART_MAP) {
      if (rx.test(lower)) {
        body = label;
        break;
      }
    }
    const status = /\b(gtd|game-time decision|questionable)\b/i.test(lower)
      ? "GTD"
      : /\b(ruled out|listed as out|is out|will be out|out indefinitely|out for|surgery|will miss|sidelined)\b/i.test(
            lower,
          )
        ? "OUT"
        : /\b(doubtful)\b/i.test(lower)
          ? "DOUBTFUL"
          : /\b(probable)\b/i.test(lower)
            ? "PROBABLE"
            : "STATUS";

    const sig = `${eventDate}:${playerKey || teamTag}:${body}_${status}`;
    const statusLabelVi =
      status === "GTD"
        ? "Game-Time Decision (GTD)"
        : status === "OUT"
          ? "OUT — vắng mặt"
          : status === "STATUS"
            ? "theo dõi y tế"
            : status;
    const headline =
      body === "INJURY" && status === "STATUS"
        ? `${playerName || teamTag}: Cập nhật tình hình chấn thương`
        : `${playerName || teamTag}: Chấn thương ${body === "INJURY" ? "" : `${body} `}— ${statusLabelVi}`.replace(/\s+/g, " ");
    return {
      category: "INJURY",
      priority_badge: status === "OUT" ? "INJURY OUT" : status === "GTD" ? "GTD ALERT" : "INJURY UPDATE",
      event_signature: sig,
      headline_vi: headline,
      summary_vi: `Báo cáo y tế mới nhất ghi nhận tình trạng ${statusLabelVi} cho ${playerName || teamTag}. ${truncateAtWord(t, 135)}`,
    };
  }

  // SIDELINE / general league news
  const normalizedSlug = t
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .slice(0, 48);
  const cleanHint = headlineHint?.trim();
  const teamPrefix = teams.length ? `[${teams.join("/")}] ` : "";
  if (cleanHint && t.startsWith(cleanHint)) {
    const descOnly = t.slice(cleanHint.length).replace(/^\s*[—–-]\s*/, "").trim();
    return {
      category: "SIDELINE",
      priority_badge: "LEAGUE WIRE",
      event_signature: `${eventDate}:${playerKey || teamTag}:${normalizedSlug}`,
      headline_vi: `${teamPrefix}${truncateAtWord(cleanHint, 115)}`,
      summary_vi: truncateAtWord(descOnly || cleanHint, 210),
    };
  }
  return {
    category: "SIDELINE",
    priority_badge: "LEAGUE WIRE",
    event_signature: `${eventDate}:${playerKey || teamTag}:${normalizedSlug}`,
    headline_vi: `${teamPrefix}${truncateAtWord(t, 105)}`,
    summary_vi: truncateAtWord(t, 200),
  };
}

async function tryGeminiEditorial(
  rawText: string,
  eventDate: string,
): Promise<{
  category: WireCategory;
  priority_badge: string;
  event_signature: string;
  headline_vi: string;
  summary_vi: string;
} | null> {
  const apiKey = getEnvVar("GEMINI_API_KEY");
  if (!apiKey) return null;

  try {
    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: `Analyze this NBA wire item and return strict JSON.
Date: ${eventDate}
Raw text: "${rawText}"
Rules:
- category: one of TRADE, SIGNING, WAIVER, INJURY, SIDELINE
- event_signature: canonical uppercase deduplication key formatted as YYYY-MM-DD:ENTITY:CANONICAL_EVENT (e.g. ${eventDate}:LUKA_DONCIC:WRIST_GTD or ${eventDate}:GSW_BKN:TRADE_TALKS)
- priority_badge: concise uppercase badge <= 20 chars
- headline_vi: crisp Vietnamese sports-desk headline
- summary_vi: max 2 concise Vietnamese sentences preserving exact NBA terms (Two-Way Contract, Pick Swap, First/Second Apron, Mid-Level Exception, Buyout, Game-Time Decision / GTD, Drop Coverage).`,
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            category: { type: Type.STRING },
            priority_badge: { type: Type.STRING },
            event_signature: { type: Type.STRING },
            headline_vi: { type: Type.STRING },
            summary_vi: { type: Type.STRING },
          },
          required: [
            "category",
            "priority_badge",
            "event_signature",
            "headline_vi",
            "summary_vi",
          ],
        },
      },
    });

    const txt = response.text;
    if (!txt) return null;
    const parsed = JSON.parse(txt) as {
      category: string;
      priority_badge: string;
      event_signature: string;
      headline_vi: string;
      summary_vi: string;
    };
    const validCats: WireCategory[] = ["TRADE", "SIGNING", "WAIVER", "INJURY", "SIDELINE"];
    const category = validCats.includes(parsed.category as WireCategory)
      ? (parsed.category as WireCategory)
      : "SIDELINE";
    return {
      category,
      priority_badge: String(parsed.priority_badge || "LEAGUE WIRE").slice(0, 25),
      event_signature: String(parsed.event_signature).toUpperCase(),
      headline_vi: String(parsed.headline_vi),
      summary_vi: String(parsed.summary_vi),
    };
  } catch {
    return null;
  }
}

export async function processRawWireItem(
  rawText: string,
  source: string,
  options?: {
    sourceUrl?: string | null;
    headlineHint?: string;
    publishedAt?: string;
    eventDate?: string;
    forceRuleBased?: boolean;
    repo?: CourtWireRepository;
    relatedTeams?: string[];
    prefetchedPlayers?: Player[];
  },
): Promise<ProcessWireResult> {
  const repo = options?.repo ?? getRepo();
  const eventDate = options?.eventDate ?? new Date().toISOString().slice(0, 10);
  const cleanedText = rawText.trim().replace(/\s+/g, " ");
  const allPlayers = options?.prefetchedPlayers ?? (await repo.getAllPlayers());
  const dbPlayers = allPlayers.map((p) => p.full_name);

  const teams = Array.from(
    new Set([...(options?.relatedTeams ?? []), ...extractTeams(cleanedText)]),
  ).sort();
  const playerName = extractPlayerName(cleanedText, dbPlayers);

  let usedGemini = false;
  let classified = null;
  if (!options?.forceRuleBased && getEnvVar("GEMINI_API_KEY")) {
    classified = await tryGeminiEditorial(cleanedText, eventDate);
    if (classified) usedGemini = true;
  }
  if (!classified) {
    classified = classifyDeterministic(
      cleanedText,
      teams,
      playerName,
      eventDate,
      options?.headlineHint,
    );
  }

  const semanticHash = crypto
    .createHash("sha256")
    .update(classified.event_signature)
    .digest("hex");

  const existing = await repo.findWireItemByHashWithinHours(semanticHash, 12);
  if (existing) {
    const { item, incremented } = await repo.incrementWireCorroboration(
      existing.id,
      source,
      options?.sourceUrl ?? null,
    );
    return {
      item,
      deduplicated: true,
      incremented,
      eventSignature: classified.event_signature,
      usedGemini,
    };
  }

  // Avoid re-inserting wire items whose semantic hash already exists beyond the 12h corroboration window
  const olderExisting = await repo.findWireItemByHashWithinHours(semanticHash, 24 * 365);
  if (olderExisting) {
    return {
      item: olderExisting,
      deduplicated: true,
      incremented: false,
      eventSignature: classified.event_signature,
      usedGemini,
    };
  }

  let relatedPlayerIds: string[] = [];
  if (playerName) {
    const normalizedTarget = playerName.trim().toLowerCase();
    const matched = options?.prefetchedPlayers
      ? allPlayers.find((p) => p.full_name.trim().toLowerCase() === normalizedTarget) ?? null
      : await repo.findPlayerByName(playerName);
    if (matched) relatedPlayerIds = [matched.id];
  }

  const item = await repo.insertWireItem({
    semantic_hash: semanticHash,
    category: classified.category,
    priority_badge: classified.priority_badge,
    headline_vi: classified.headline_vi,
    summary_vi: classified.summary_vi,
    related_teams: teams,
    related_players: relatedPlayerIds,
    primary_source: source,
    source_url: options?.sourceUrl ?? null,
    corroborating_sources: [source],
    corroborating_count: 1,
    published_at: options?.publishedAt ?? new Date().toISOString(),
  });

  return {
    item,
    deduplicated: false,
    incremented: false,
    eventSignature: classified.event_signature,
    usedGemini,
  };
}
