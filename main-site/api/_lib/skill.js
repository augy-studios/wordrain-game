// A player's skill for matchmaking: a percentile in [0, 1], 1 the best, worked
// out from this browser's own submitted games (runs carry the client key and
// link to the leaderboard row they became). Null when it has none, or when
// the function in migrations/003_wordrain_match_skill.sql is not applied yet,
// so a search still works, unrated.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("wordrain_match_skill", { p_client_key: clientKey });
    const n = typeof value === "string" ? Number(value) : value;
    return typeof n === "number" && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
  } catch {
    return null;
  }
}
