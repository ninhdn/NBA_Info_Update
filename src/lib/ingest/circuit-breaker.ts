import { getRepo } from "@/lib/db";
import type { CourtWireRepository } from "@/lib/db/repository";
import type { ProviderMode } from "@/lib/types";

const BACKOFF_DELAYS_MS = [1000, 3000];
const FALLBACK_WINDOW_MS = 15 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface CircuitBreakerResult<T> {
  data: T;
  provider: ProviderMode;
  latencyMs: number;
  fallbackTriggered: boolean;
  error?: string;
}

export async function executeWithCircuitBreaker<T>(opts: {
  workerName: string;
  primary: () => Promise<T>;
  fallback: () => Promise<T>;
  validate: (data: T) => boolean;
  repo?: CourtWireRepository;
  bypassFallback?: boolean;
}): Promise<CircuitBreakerResult<T>> {
  const repo = opts.repo ?? getRepo();
  const existing = await repo.getPipelineHealth(opts.workerName);
  const now = Date.now();

  const shouldUseFallbackDirectly =
    !opts.bypassFallback &&
    existing?.active_provider === "FALLBACK" &&
    existing.fallback_until != null &&
    Date.parse(existing.fallback_until) > now;

  if (shouldUseFallbackDirectly) {
    const start = Date.now();
    const data = await opts.fallback();
    const latencyMs = Date.now() - start;
    if (opts.validate(data)) {
      await repo.upsertPipelineHealth({
        worker_name: opts.workerName,
        active_provider: "FALLBACK",
        consecutive_failures: existing?.consecutive_failures ?? 1,
        last_latency_ms: latencyMs,
        fallback_until: existing?.fallback_until ?? null,
        last_success_at: new Date().toISOString(),
        last_error: existing?.last_error ?? null,
      });

      return {
        data,
        provider: "FALLBACK",
        latencyMs,
        fallbackTriggered: true,
        error: existing?.last_error ?? undefined,
      };
    }
    // If cached fallback is empty/invalid (e.g. cold empty DB), fall through to try primary()
  }

  let lastPrimaryError = "";
  for (let attempt = 0; attempt <= BACKOFF_DELAYS_MS.length; attempt++) {
    const start = Date.now();
    try {
      const data = await opts.primary();
      const latencyMs = Date.now() - start;
      if (!opts.validate(data)) {
        throw new Error(`Primary schema validation failed for ${opts.workerName}`);
      }
      const shouldSkipHealthWrite =
        existing?.active_provider === "PRIMARY" &&
        existing.consecutive_failures === 0 &&
        existing.last_error == null &&
        existing.last_success_at != null &&
        Date.now() - Date.parse(existing.last_success_at) < 15 * 60_000;

      if (!shouldSkipHealthWrite) {
        await repo.upsertPipelineHealth({
          worker_name: opts.workerName,
          active_provider: "PRIMARY",
          consecutive_failures: 0,
          last_latency_ms: latencyMs,
          fallback_until: null,
          last_success_at: new Date().toISOString(),
          last_error: null,
        });
      }
      return {
        data,
        provider: "PRIMARY",
        latencyMs,
        fallbackTriggered: false,
      };
    } catch (err) {
      lastPrimaryError = err instanceof Error ? err.message : String(err);
      if (attempt < BACKOFF_DELAYS_MS.length) {
        await sleep(BACKOFF_DELAYS_MS[attempt]);
      }
    }
  }

  // Primary exhausted retries -> trip circuit breaker to FALLBACK for 15 minutes
  const fallbackUntil = new Date(Date.now() + FALLBACK_WINDOW_MS).toISOString();
  const consecutiveFailures = (existing?.consecutive_failures ?? 0) + 1;
  const startFb = Date.now();
  try {
    const fbData = await opts.fallback();
    const latencyMs = Date.now() - startFb;
    if (!opts.validate(fbData)) {
      throw new Error(`Fallback validation failed for ${opts.workerName}`);
    }
    await repo.upsertPipelineHealth({
      worker_name: opts.workerName,
      active_provider: "FALLBACK",
      consecutive_failures: consecutiveFailures,
      last_latency_ms: latencyMs,
      fallback_until: fallbackUntil,
      last_success_at: new Date().toISOString(),
      last_error: `Primary failed (${lastPrimaryError}); switched to FALLBACK`,
    });
    return {
      data: fbData,
      provider: "FALLBACK",
      latencyMs,
      fallbackTriggered: true,
      error: lastPrimaryError,
    };
  } catch (fbErr) {
    const fbMsg = fbErr instanceof Error ? fbErr.message : String(fbErr);
    await repo.upsertPipelineHealth({
      worker_name: opts.workerName,
      active_provider: "FALLBACK",
      consecutive_failures: consecutiveFailures,
      last_latency_ms: Date.now() - startFb,
      fallback_until: fallbackUntil,
      last_success_at: existing?.last_success_at ?? null,
      last_error: `Primary: ${lastPrimaryError} | Fallback: ${fbMsg}`,
    });
    throw new Error(`[${opts.workerName}] Both primary and fallback failed: ${fbMsg}`);
  }
}
