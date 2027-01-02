import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export type Database = SupabaseClient;

/** Connects to Supabase with the secrets in .env. */
export function connectDatabase(): Database {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY;
  if (!url || !key) {
    throw new Error("Set SUPABASE_URL and SUPABASE_SECRET_KEY in .env (see .env.example).");
  }
  return createClient(url, key, { auth: { persistSession: false } });
}
