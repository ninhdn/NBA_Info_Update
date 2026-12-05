import { getRepo } from "@/lib/db";
import { getCloudflareEnv } from "./env";

const globalForEdgeState = globalThis as unknown as {
  __courtWireEdgeState?: Map<string, { value: string; expiresAt: number | null }>;
};

function isHighFrequencyStateKey(key: string): boolean {
  return key === "scheduler:state" || key === "live:version" || key.startsWith("plays:");
}

function getMemoryMap(): Map<string, { value: string; expiresAt: number | null }> {
  if (!globalForEdgeState.__courtWireEdgeState) {
    globalForEdgeState.__courtWireEdgeState = new Map();
  }
  return globalForEdgeState.__courtWireEdgeState;
}

export async function readEdgeState<T>(key: string): Promise<T | null> {
  const cfEnv = getCloudflareEnv();

  if (!isHighFrequencyStateKey(key) && cfEnv?.CACHE) {
    try {
      const raw = await cfEnv.CACHE.get(key, "text");
      if (raw) {
        return JSON.parse(raw) as T;
      }
    } catch {
      // Fallback to repository or memory
    }
  }

  try {
    const persisted = await getRepo().getSyncState<T>(key);
    if (persisted !== null) {
      return persisted;
    }
  } catch {
    // Non-fatal; fallback to memory
  }

  const mem = getMemoryMap().get(key);
  if (mem) {
    if (mem.expiresAt !== null && Date.now() > mem.expiresAt) {
      getMemoryMap().delete(key);
      return null;
    }
    try {
      return JSON.parse(mem.value) as T;
    } catch {
      return null;
    }
  }

  return null;
}

export async function writeEdgeState<T>(
  key: string,
  value: T,
  ttlSeconds?: number,
): Promise<void> {
  const serialized = JSON.stringify(value);
  const cfEnv = getCloudflareEnv();

  getMemoryMap().set(key, {
    value: serialized,
    expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
  });

  if (!isHighFrequencyStateKey(key) && cfEnv?.CACHE) {
    try {
      await cfEnv.CACHE.put(
        key,
        serialized,
        ttlSeconds ? { expirationTtl: Math.max(60, ttlSeconds) } : undefined,
      );
    } catch {
      // Non-fatal
    }
  }

  try {
    await getRepo().setSyncState(key, value);
  } catch {
    // Non-fatal
  }
}
