#!/usr/bin/env node
// js/resume.js: the online match a tab remembers so a reload can reopen it.
// Fresh ones come back checked, stale or damaged ones are removed.
//
// Run: node scripts/test-resume.mjs

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RESUME_KEY, RESUME_MAX_AGE_MS, clearMatch, loadMatch, saveMatch } from "../main-site/js/resume.js";

let failures = 0;
const check = (ok, what) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

const fake = () => {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k), map };
};
const match = { role: "host", code: "BCD234", size: 3, players: [{ name: "Ann", host: true }, { name: "Bo", host: false }], settings: { mode: "Word race" } };
const T = 1_000_000;

let s = fake();
check(loadMatch(s, T) === null, "nothing remembered, nothing returned");
saveMatch(s, match, T);
let got = loadMatch(s, T + 60_000);
check(got?.role === "host" && got.code === "BCD234" && got.size === 3, "a fresh match comes back");
check(got.players.length === 2 && got.settings.mode === "Word race", "players and settings come back");
check(s.map.has(RESUME_KEY), "the key stays while the match is fresh");

check(loadMatch(s, T + RESUME_MAX_AGE_MS) !== null, "still good at exactly 15 minutes");
check(loadMatch(s, T + RESUME_MAX_AGE_MS + 1) === null && !s.map.has(RESUME_KEY), "older than 15 minutes: gone and removed");

s = fake();
saveMatch(s, { role: "host", code: "BCD234", size: 4, players: [], settings: {} }, T);
got = loadMatch(s, T + 1000);
check(got?.role === "host" && got.size === 4 && got.players.length === 0, "a party host record comes back");

s = fake();
saveMatch(s, { ...match, role: "guest" }, T);
check(loadMatch(s, T).role === "guest", "a guest match comes back as a guest");

for (const [what, value] of [
  ["not json", "{oops"],
  ["a bad code", JSON.stringify({ ...match, code: "ab", at: T })],
  ["a lower case code", JSON.stringify({ ...match, code: "bcd234", at: T })],
  ["a bad role", JSON.stringify({ ...match, role: "admin", at: T })],
  ["no timestamp", JSON.stringify(match)],
  ["a timestamp from the future", JSON.stringify({ ...match, at: T + 3_600_000 })],
]) {
  s = fake();
  s.setItem(RESUME_KEY, value);
  check(loadMatch(s, T) === null && !s.map.has(RESUME_KEY), `${what}: refused and removed`);
}

s = fake();
saveMatch(s, { ...match, size: 99, players: "x", settings: [1] }, T);
got = loadMatch(s, T);
check(got.size === 4 && got.players.length === 0 && Object.keys(got.settings).length === 0, "size, players and settings are cleaned");

saveMatch(s, match, T);
clearMatch(s);
check(loadMatch(s, T) === null, "clear forgets it");
const broken = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); }, removeItem() { throw new Error("blocked"); } };
saveMatch(broken, match, T);
check(loadMatch(broken, T) === null, "blocked storage is not an error");

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site");
const sw = readFileSync(join(root, "sw.js"), "utf8");
check(sw.includes('"/js/resume.js"'), "resume.js is precached");

if (failures) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nresume ok");
