#!/usr/bin/env node
import { generateSupabaseJwt } from "./supabase-jwt.mjs";

const role = process.argv[2] || "anon";
try {
  if (process.env.NODE_ENV === "production" && role === "service_role") {
    throw new Error("Refusing to generate or print a service_role JWT in production; use the configured Supabase runtime credentials.");
  }
  process.stdout.write(generateSupabaseJwt(role, process.env.JWT_SECRET || ""));
} catch (error) {
  process.stderr.write(`[supabase-jwt] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
