import type { CourtWireRepository } from "./repository";
import { SqliteRepository } from "./sqlite-repo";
import { SupabaseRepository } from "./supabase-repo";

const globalForRepo = globalThis as unknown as {
  __courtWireRepo?: CourtWireRepository;
};

export function getRepo(): CourtWireRepository {
  if (globalForRepo.__courtWireRepo) {
    return globalForRepo.__courtWireRepo;
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (supabaseUrl && supabaseKey) {
    globalForRepo.__courtWireRepo = new SupabaseRepository(supabaseUrl, supabaseKey);
  } else {
    globalForRepo.__courtWireRepo = new SqliteRepository();
  }

  return globalForRepo.__courtWireRepo;
}

export function createIsolatedSqliteRepo(dbPath: string): SqliteRepository {
  return new SqliteRepository(dbPath);
}
