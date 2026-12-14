// An online match, remembered for this tab only, so a reload can reopen it as
// an ordinary party: the host hosts the same code again, a guest rejoins it.
// sessionStorage, so another tab or a later visit never inherits it, and it
// lapses after 15 minutes. Takes the storage as an argument so the rules run
// in node (scripts/test-resume.mjs).

import { isValidCode, normaliseCode } from "./net.js";

export const RESUME_KEY = "wordrain.onlineMatch";
export const RESUME_MAX_AGE_MS = 15 * 60 * 1000;

export function saveMatch(storage, { role, code, size, players, settings }, now = Date.now()) {
  try {
    storage.setItem(RESUME_KEY, JSON.stringify({ role, code, size, players, settings, at: now }));
  } catch {
    // Not remembered: a reload then lands in the ordinary lobby.
  }
}

export function clearMatch(storage) {
  try {
    storage.removeItem(RESUME_KEY);
  } catch {
    // Nothing to forget.
  }
}

// The remembered match, checked, or null. A stale or damaged one is removed.
export function loadMatch(storage, now = Date.now()) {
  let raw = null;
  try {
    raw = storage.getItem(RESUME_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  let m = null;
  try {
    m = JSON.parse(raw);
  } catch {
    // Falls through to the removal below.
  }
  const fresh = m && Number.isFinite(m.at) && m.at <= now + 60000 && now - m.at <= RESUME_MAX_AGE_MS;
  const code = normaliseCode(m?.code);
  if (!fresh || (m.role !== "host" && m.role !== "guest") || !isValidCode(code) || code !== m.code) {
    clearMatch(storage);
    return null;
  }
  return {
    role: m.role,
    code,
    size: Math.max(2, Math.min(4, Math.floor(Number(m.size) || 2))),
    players: Array.isArray(m.players)
      ? m.players.slice(0, 16).map((p) => ({ name: String(p?.name ?? "").slice(0, 40), host: p?.host === true }))
      : [],
    settings: m.settings && typeof m.settings === "object" && !Array.isArray(m.settings) ? m.settings : {},
    at: m.at,
  };
}
