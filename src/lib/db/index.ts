import { getCloudflareEnv, getEnvVar } from "@/lib/cloudflare/env";
import { D1Repository } from "./d1-repo";
import { FailoverRepository } from "./failover-repo";
import type { CourtWireRepository } from "./repository";
import { SqliteRepository } from "./sqlite-repo";
import { SupabaseRepository } from "./supabase-repo";

const globalForRepo = globalThis as unknown as {
  __courtWireRepo?: CourtWireRepository;
  __courtWireSupabaseRepo?: { url: string; key: string; repo: SupabaseRepository };
};

function getOrCreateSupabaseRepo(url: string, key: string): SupabaseRepository {
  const cached = globalForRepo.__courtWireSupabaseRepo;
  if (cached && cached.url === url && cached.key === key) {
    return cached.repo;
  }
  const repo = new SupabaseRepository(url, key);
  globalForRepo.__courtWireSupabaseRepo = { url, key, repo };
  return repo;
}

export function getRepo(): CourtWireRepository {
  const cfEnv = getCloudflareEnv();
  const supabaseUrl = getEnvVar("NEXT_PUBLIC_SUPABASE_URL");
  const supabaseKey =
    getEnvVar("SUPABASE_SERVICE_ROLE_KEY") || getEnvVar("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  const dbMode = (getEnvVar("DB_MODE") ?? "supabase-first").toLowerCase();

  if (cfEnv?.DB) {
    // Always construct request-scoped D1Repository from current Cloudflare bindings
    const d1Repo = new D1Repository(cfEnv.DB);
    if (supabaseUrl && supabaseKey && dbMode !== "d1-only") {
      const supabaseRepo = getOrCreateSupabaseRepo(supabaseUrl, supabaseKey);
      if (dbMode === "d1-first") {
        return new FailoverRepository(d1Repo, supabaseRepo);
      }
      return new FailoverRepository(supabaseRepo, d1Repo);
    }
    return d1Repo;
  }

  if (globalForRepo.__courtWireRepo) {
    return globalForRepo.__courtWireRepo;
  }

  const sqliteRepo = new SqliteRepository();
  if (supabaseUrl && supabaseKey && dbMode !== "sqlite-only") {
    const supabaseRepo = getOrCreateSupabaseRepo(supabaseUrl, supabaseKey);
    globalForRepo.__courtWireRepo = new FailoverRepository(supabaseRepo, sqliteRepo);
  } else {
    globalForRepo.__courtWireRepo = sqliteRepo;
  }

  return globalForRepo.__courtWireRepo;
}

export function createIsolatedSqliteRepo(dbPath: string): SqliteRepository {
  return new SqliteRepository(dbPath);
}
