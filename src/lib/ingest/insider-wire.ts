import { getTeamByNbaId, normalizeTeamCode } from "@/lib/data/nba-teams";
import { getRepo } from "@/lib/db";
import type { CourtWireRepository } from "@/lib/db/repository";
import { executeWithCircuitBreaker } from "@/lib/ingest/circuit-breaker";
import { fetchJsonWithHeaders, fetchWithHeaders } from "@/lib/ingest/http";
import type { WireItem } from "@/lib/types";
import { processRawWireItem } from "@/lib/wire/processor";

interface RawWireCandidate {
  rawText: string;
  source: string;
  sourceUrl?: string;
  headlineHint?: string;
  publishedAt?: string;
  eventDate?: string;
  relatedTeams?: string[];
}

interface NbaMovementResponse {
  NBA_Player_Movement?: {
    rows?: Array<{
      Transaction_Type?: string;
      TRANSACTION_DATE?: string;
      TRANSACTION_DESCRIPTION?: string;
      TEAM_ID?: number;
      TEAM_SLUG?: string;
      PLAYER_ID?: number;
      PLAYER_SLUG?: string;
      Additional_Sort?: number;
    }>;
  };
}

interface BlueskyFeedResponse {
  feed?: Array<{
    post?: {
      uri?: string;
      record?: {
        text?: string;
        createdAt?: string;
        reply?: unknown;
        facets?: Array<{
          features?: Array<{
            $type?: string;
            uri?: string;
          }>;
        }>;
      };
      embed?: {
        external?: {
          uri?: string;
        };
      };
      author?: {
        handle?: string;
        displayName?: string;
      };
    };
  }>;
}

interface EspnNewsResponse {
  articles?: Array<{
    headline?: string;
    description?: string;
    published?: string;
    links?: {
      web?: { href?: string };
      mobile?: { href?: string };
    };
    categories?: Array<{
      type?: string;
      description?: string;
    }>;
  }>;
}

const BSKY_ACCOUNTS: Array<{ actor: string; label: string }> = [
  { actor: "shamsbot.bsky.social", label: "Shams Charania (Bluesky)" },
  { actor: "keithsmithnba.bsky.social", label: "Keith Smith" },
  { actor: "nba.com", label: "NBA Official" },
];

async function fetchNbaPlayerMovement(): Promise<RawWireCandidate[]> {
  const data = await fetchJsonWithHeaders<NbaMovementResponse>(
    "https://stats.nba.com/js/data/playermovement/NBA_Player_Movement.json",
  );
  const rows = data.NBA_Player_Movement?.rows ?? [];
  const candidates: RawWireCandidate[] = [];

  for (const r of rows.slice(0, 14)) {
    const desc = r.TRANSACTION_DESCRIPTION?.trim();
    if (!desc) continue;
    const teams: string[] = [];
    if (r.TEAM_ID) {
      const t = getTeamByNbaId(Math.trunc(r.TEAM_ID));
      if (t) teams.push(t.id);
    }
    if (r.Additional_Sort) {
      const t2 = getTeamByNbaId(Math.trunc(r.Additional_Sort));
      if (t2) teams.push(t2.id);
    }
    const txDate = r.TRANSACTION_DATE ? r.TRANSACTION_DATE.slice(0, 10) : undefined;
    candidates.push({
      rawText: `${r.Transaction_Type ? `[${r.Transaction_Type}] ` : ""}${desc}`,
      source: "NBA Official Transactions",
      sourceUrl: "https://www.nba.com/players/transactions",
      publishedAt: r.TRANSACTION_DATE ? new Date(r.TRANSACTION_DATE).toISOString() : undefined,
      eventDate: txDate,
      relatedTeams: teams,
    });
  }
  return candidates;
}

async function fetchBlueskyInsiders(): Promise<RawWireCandidate[]> {
  const settled = await Promise.allSettled(
    BSKY_ACCOUNTS.map(async (acc) => {
      const data = await fetchJsonWithHeaders<BlueskyFeedResponse>(
        `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(acc.actor)}&limit=8`,
      );
      const out: RawWireCandidate[] = [];
      for (const item of data.feed ?? []) {
        if (item.post?.record?.reply) continue;
        const text = item.post?.record?.text?.trim();
        if (!text || text.length < 24) continue;
        if (/^[\p{Extended_Pictographic}\s]*Reposted/iu.test(text) && text.length < 40) continue;

        let cleaned = text.replace(/[\p{Extended_Pictographic}]/gu, "").trim();
        const withoutInlineUrl = cleaned
          .replace(/\s*(?:-?\s*via\s+@?\S+\s+)?(?:https?:\/\/\S+|www\.\S+)\s*/gi, " ")
          .replace(/\s+/g, " ")
          .trim();
        if (withoutInlineUrl.length >= 24) {
          cleaned = withoutInlineUrl;
        }
        if (!cleaned) continue;

        const rkey = item.post?.uri?.split("/").pop();
        const handle = item.post?.author?.handle || acc.actor;
        const bskyPostUrl = rkey ? `https://bsky.app/profile/${handle}/post/${rkey}` : undefined;
        const facetUrl = item.post?.record?.facets
          ?.flatMap((f) => f.features ?? [])
          .find((ft) => ft.uri && /^https?:\/\//i.test(ft.uri))?.uri;
        const extUrl = item.post?.embed?.external?.uri;
        const sourceUrl =
          (extUrl && /^https?:\/\//i.test(extUrl) ? extUrl : undefined) ||
          facetUrl ||
          bskyPostUrl;

        const createdAt = item.post?.record?.createdAt;
        out.push({
          rawText: cleaned,
          source: acc.label,
          sourceUrl,
          publishedAt: createdAt ? new Date(createdAt).toISOString() : undefined,
          eventDate: createdAt ? createdAt.slice(0, 10) : undefined,
        });
      }
      return out;
    }),
  );

  const candidates: RawWireCandidate[] = [];
  for (const r of settled) {
    if (r.status === "fulfilled") candidates.push(...r.value);
  }
  return candidates;
}

async function fetchRealGmBestEffort(): Promise<RawWireCandidate[]> {
  try {
    const res = await fetchWithHeaders("https://basketball.realgm.com/nba/transactions", {
      timeoutMs: 4000,
    });
    const html = await res.text();
    const matches = html.match(/<li[^>]*>(.*?)<\/li>/gi) ?? [];
    const out: RawWireCandidate[] = [];
    for (const m of matches.slice(0, 8)) {
      const text = m.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (text.length > 25 && /(signed|traded|waived|claimed|two-way)/i.test(text)) {
        const hrefMatch = /<a[^>]+href=["']([^"']+)["']/i.exec(m);
        let sourceUrl = "https://basketball.realgm.com/nba/transactions";
        if (hrefMatch?.[1]) {
          try {
            sourceUrl = new URL(hrefMatch[1], "https://basketball.realgm.com").toString();
          } catch {
            // Keep default RealGM transactions URL
          }
        }
        out.push({ rawText: text, source: "RealGM Wire", sourceUrl });
      }
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchEspnNews(): Promise<RawWireCandidate[]> {
  const data = await fetchJsonWithHeaders<EspnNewsResponse>(
    "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/news?limit=25",
  );
  const out: RawWireCandidate[] = [];
  for (const a of data.articles ?? []) {
    const headline = a.headline?.trim();
    const desc = a.description?.trim();
    const text = [headline, desc].filter(Boolean).join(" — ").trim();
    if (!text) continue;
    const teams: string[] = [];
    for (const c of a.categories ?? []) {
      if (c.type === "team" && c.description) {
        const code = normalizeTeamCode(c.description);
        if (code) teams.push(code);
      }
    }
    const rawUrl =
      a.links?.web?.href || a.links?.mobile?.href || "https://www.espn.com/nba/";
    const sourceUrl = rawUrl.replace(/^http:\/\/((?:[\w-]+\.)?(?:espn|nba)\.com)/i, "https://$1");
    out.push({
      rawText: text,
      headlineHint: headline,
      source: "ESPN NBA Wire",
      sourceUrl,
      publishedAt: a.published ? new Date(a.published).toISOString() : undefined,
      eventDate: a.published ? a.published.slice(0, 10) : undefined,
      relatedTeams: teams,
    });
  }
  return out;
}

async function hashWireCandidates(candidates: RawWireCandidate[]): Promise<string> {
  const canonical = candidates
    .map((c) => [c.source, c.rawText, c.sourceUrl ?? "", c.eventDate ?? ""])
    .sort((a, b) => {
      const ka = `${a[0]}|${a[1]}|${a[2]}|${a[3]}`;
      const kb = `${b[0]}|${b[1]}|${b[2]}|${b[3]}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
  const encoded = new TextEncoder().encode(JSON.stringify(canonical));
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function ingestInsiderWire(repo: CourtWireRepository = getRepo()): Promise<{
  processed: number;
  created: number;
  deduplicated: number;
  provider: "PRIMARY" | "FALLBACK";
  latencyMs: number;
  items: WireItem[];
}> {
  const result = await executeWithCircuitBreaker<RawWireCandidate[]>({
    workerName: "insider_wire",
    repo,
    primary: async () => {
      const [pmRes, bskyRes, rgmRes, espnRes] = await Promise.allSettled([
        fetchNbaPlayerMovement(),
        fetchBlueskyInsiders(),
        fetchRealGmBestEffort(),
        fetchEspnNews(),
      ]);
      const merged: RawWireCandidate[] = [];
      if (pmRes.status === "fulfilled") merged.push(...pmRes.value);
      if (bskyRes.status === "fulfilled") merged.push(...bskyRes.value);
      if (rgmRes.status === "fulfilled") merged.push(...rgmRes.value);
      if (espnRes.status === "fulfilled") merged.push(...espnRes.value.slice(0, 12));
      return merged;
    },
    fallback: async () => {
      return await fetchEspnNews();
    },
    validate: (items) => Array.isArray(items) && items.length > 0,
  });

  const currentHash = await hashWireCandidates(result.data);
  const savedHash = await repo
    .getSyncState<{ hash?: string }>("wire:last_hash")
    .catch(() => null);
  if (result.data.length > 0 && savedHash?.hash === currentHash) {
    const existingItems = await repo.getWireItems({ limit: 50 });
    if (existingItems.length > 0) {
      return {
        processed: result.data.length,
        created: 0,
        deduplicated: result.data.length,
        provider: result.provider,
        latencyMs: result.latencyMs,
        items: existingItems,
      };
    }
  }

  const allPlayers = await repo.getAllPlayers();
  let created = 0;
  let deduplicated = 0;
  for (const candidate of result.data) {
    const res = await processRawWireItem(candidate.rawText, candidate.source, {
      sourceUrl: candidate.sourceUrl ?? null,
      headlineHint: candidate.headlineHint,
      publishedAt: candidate.publishedAt,
      eventDate: candidate.eventDate,
      relatedTeams: candidate.relatedTeams,
      prefetchedPlayers: allPlayers,
      repo,
    });
    if (res.deduplicated) deduplicated += 1;
    else created += 1;
  }

  if (result.data.length > 0) {
    await repo
      .setSyncState("wire:last_hash", {
        hash: currentHash,
        count: result.data.length,
        updatedAt: new Date().toISOString(),
      })
      .catch(() => null);
  }

  return {
    processed: result.data.length,
    created,
    deduplicated,
    provider: result.provider,
    latencyMs: result.latencyMs,
    items: await repo.getWireItems({ limit: 50 }),
  };
}
