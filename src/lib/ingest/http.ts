export const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.nba.com/",
  Origin: "https://www.nba.com",
};

export class HttpStatusError extends Error {
  public readonly status: number;
  public readonly url: string;

  constructor(status: number, url: string, message?: string) {
    super(message || `HTTP ${status} from ${url}`);
    this.name = "HttpStatusError";
    this.status = status;
    this.url = url;
  }
}

function buildHeadersForUrl(targetUrl: string, customHeaders?: Record<string, string>): Record<string, string> {
  let host = "";
  try {
    host = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    host = "";
  }

  if (host.endsWith("espn.com")) {
    return {
      "User-Agent": BROWSER_HEADERS["User-Agent"],
      Accept: BROWSER_HEADERS.Accept,
      "Accept-Language": BROWSER_HEADERS["Accept-Language"],
      Referer: "https://www.espn.com/",
      ...(customHeaders ?? {}),
    };
  }

  return {
    ...BROWSER_HEADERS,
    ...(customHeaders ?? {}),
  };
}

const ESPN_MIRROR_TTL_MS = 10 * 60_000;
const globalForHttp = globalThis as unknown as {
  __courtWireEspnPreferWebUntil?: number;
};

function resolveInitialUrl(url: string): string {
  if (
    url.startsWith("https://site.api.espn.com/") &&
    (globalForHttp.__courtWireEspnPreferWebUntil ?? 0) > Date.now()
  ) {
    return url.replace("https://site.api.espn.com/", "https://site.web.api.espn.com/");
  }
  return url;
}

export async function fetchWithHeaders(
  url: string,
  options?: {
    headers?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<Response> {
  const timeoutMs = options?.timeoutMs ?? 6000;
  const doFetch = (targetUrl: string) =>
    fetch(targetUrl, {
      headers: buildHeadersForUrl(targetUrl, options?.headers),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });

  const initialUrl = resolveInitialUrl(url);
  let response = await doFetch(initialUrl);
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const isBlockedOrHtml =
    (!response.ok && (response.status === 403 || response.status === 429)) ||
    contentType.includes("text/html");

  if (isBlockedOrHtml && initialUrl.startsWith("https://site.api.espn.com/")) {
    globalForHttp.__courtWireEspnPreferWebUntil = Date.now() + ESPN_MIRROR_TTL_MS;
    const mirrorUrl = initialUrl.replace("https://site.api.espn.com/", "https://site.web.api.espn.com/");
    response = await doFetch(mirrorUrl);
  } else if (isBlockedOrHtml && initialUrl.startsWith("https://site.web.api.espn.com/apis/site/v2/")) {
    globalForHttp.__courtWireEspnPreferWebUntil = 0;
    const mirrorUrl = initialUrl.replace("https://site.web.api.espn.com/", "https://site.api.espn.com/");
    response = await doFetch(mirrorUrl);
  }

  if (!response.ok) {
    throw new HttpStatusError(response.status, url);
  }
  return response;
}

export async function fetchJsonWithEtag<T>(
  url: string,
  options?: {
    etag?: string | null;
    headers?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<{ notModified: true; etag: string | null } | { notModified: false; data: T; etag: string | null }> {
  const timeoutMs = options?.timeoutMs ?? 4500;
  const targetUrl = resolveInitialUrl(url);
  const headers = buildHeadersForUrl(targetUrl, {
    ...(options?.headers ?? {}),
    ...(options?.etag ? { "If-None-Match": options.etag } : {}),
  });

  const response = await fetch(targetUrl, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });

  if (response.status === 304) {
    return { notModified: true, etag: response.headers.get("etag") ?? options?.etag ?? null };
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const isBlockedOrHtml =
    (!response.ok && (response.status === 403 || response.status === 429)) ||
    contentType.includes("text/html");

  if (isBlockedOrHtml && targetUrl.startsWith("https://site.api.espn.com/")) {
    globalForHttp.__courtWireEspnPreferWebUntil = Date.now() + ESPN_MIRROR_TTL_MS;
    const mirrorUrl = targetUrl.replace("https://site.api.espn.com/", "https://site.web.api.espn.com/");
    const retryRes = await fetch(mirrorUrl, {
      headers: buildHeadersForUrl(mirrorUrl, options?.headers),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (retryRes.status === 304) {
      return { notModified: true, etag: retryRes.headers.get("etag") ?? options?.etag ?? null };
    }
    if (!retryRes.ok) throw new HttpStatusError(retryRes.status, url);
    return {
      notModified: false,
      data: (await retryRes.json()) as T,
      etag: retryRes.headers.get("etag"),
    };
  }

  if (isBlockedOrHtml && targetUrl.startsWith("https://site.web.api.espn.com/apis/site/v2/")) {
    globalForHttp.__courtWireEspnPreferWebUntil = 0;
    const mirrorUrl = targetUrl.replace("https://site.web.api.espn.com/", "https://site.api.espn.com/");
    const retryRes = await fetch(mirrorUrl, {
      headers: buildHeadersForUrl(mirrorUrl, options?.headers),
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    if (retryRes.status === 304) {
      return { notModified: true, etag: retryRes.headers.get("etag") ?? options?.etag ?? null };
    }
    if (!retryRes.ok) throw new HttpStatusError(retryRes.status, url);
    return {
      notModified: false,
      data: (await retryRes.json()) as T,
      etag: retryRes.headers.get("etag"),
    };
  }

  if (!response.ok) {
    throw new HttpStatusError(response.status, url);
  }

  return {
    notModified: false,
    data: (await response.json()) as T,
    etag: response.headers.get("etag"),
  };
}

export async function fetchJsonWithHeaders<T>(
  url: string,
  options?: {
    headers?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<T> {
  const res = await fetchWithHeaders(url, options);
  return (await res.json()) as T;
}

export async function fetchBufferWithHeaders(
  url: string,
  options?: {
    headers?: Record<string, string>;
    timeoutMs?: number;
  },
): Promise<Uint8Array> {
  const res = await fetchWithHeaders(url, {
    ...options,
    headers: {
      Accept: "application/pdf, text/html, */*",
      Referer: "https://official.nba.com/",
      Origin: "https://official.nba.com",
      ...(options?.headers ?? {}),
    },
  });
  const ab = await res.arrayBuffer();
  return new Uint8Array(ab);
}
