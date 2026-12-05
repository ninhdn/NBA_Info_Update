import { AsyncLocalStorage } from "node:async_hooks";
import { getCloudflareContext } from "@opennextjs/cloudflare";

export interface CloudflareBindings {
  DB?: D1Database;
  CACHE?: KVNamespace;
  ASSETS?: Fetcher;
  CRON_SECRET?: string;
  GEMINI_API_KEY?: string;
  DB_MODE?: string;
  NEXT_PUBLIC_SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  NEXT_PUBLIC_SUPABASE_ANON_KEY?: string;
  [key: string]: unknown;
}

const cfEnvStorage = new AsyncLocalStorage<CloudflareBindings>();

export function runWithCloudflareEnv<T>(env: CloudflareBindings, fn: () => T): T {
  return cfEnvStorage.run(env, fn);
}

export function getCloudflareEnv(): CloudflareBindings | null {
  const fromAls = cfEnvStorage.getStore();
  if (fromAls) {
    return fromAls;
  }

  try {
    const ctx = getCloudflareContext({ async: false });
    if (ctx?.env) {
      return ctx.env as unknown as CloudflareBindings;
    }
  } catch {
    // Not running inside OpenNext / Cloudflare context (e.g. local Node.js dev or CLI test scripts)
  }

  return null;
}

export function isCloudflareRuntime(): boolean {
  const env = getCloudflareEnv();
  if (env && (env.DB || env.CACHE || env.ASSETS)) {
    return true;
  }
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

export function getEnvVar(name: string): string | undefined {
  const cfEnv = getCloudflareEnv();
  if (cfEnv && typeof cfEnv[name] === "string" && cfEnv[name]) {
    return cfEnv[name] as string;
  }
  const fromProcess = process.env[name];
  return fromProcess && fromProcess.length > 0 ? fromProcess : undefined;
}

export async function verifyBearerSecret(
  request: Request,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret) return true;
  const auth = request.headers.get("authorization") ?? "";
  const expected = `Bearer ${secret}`;
  const encoder = new TextEncoder();
  const [aHash, bHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(auth)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const aBytes = new Uint8Array(aHash);
  const bBytes = new Uint8Array(bHash);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0 && auth.length === expected.length;
}
