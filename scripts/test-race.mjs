#!/usr/bin/env node
// Runs several fields headless from js/sim.js, the way the host of a network
// race runs one for every guest, with bots that type like people, and checks
// that every game they make passes checkResult, the leaderboard's replay of
// a log. Also that one seed deals the same rain to every field.
//
// Run: node scripts/test-race.mjs

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROFILES, checkResult } from "../main-site/js/rules.js";
import { Field, lowest } from "../main-site/js/sim.js";
import { FALLBACK_WORDS, normalizeWords } from "../main-site/js/words.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site");
const buckets = normalizeWords(JSON.parse(readFileSync(join(ROOT, "wordlist.json"), "utf8")));
const dictionary = new Set([...Object.values(buckets).flat(), ...FALLBACK_WORDS]);
const isWord = (w) => dictionary.has(w);

let failures = 0;
const check = (ok, what) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

// Types the lowest word that has been on screen for `reaction` seconds, one
// letter every 1 / cps seconds, and gives up at `quitAt` seconds of game time
// so the game is sure to end.
function bot(field, { cps, reaction, quitAt }) {
  let wait = 0;
  return (dt) => {
    const { state } = field;
    if (state.time > quitAt) return;
    wait -= dt;
    if (wait > 0) return;
    const live = state.drops.filter((d) => !d.dead);
    let target = live.find((d) => d.id === state.targetId);
    if (!target) {
      if (state.input) field.clearInput();
      target = lowest(live.filter((d) => state.time - d.spawnedAt / 1000 >= reaction));
    }
    if (!target) return;
    field.typeChar(target.word[state.input.length]);
    wait = 1 / cps;
  };
}

function play(field, seed, driver, step = 1 / 60) {
  field.reset(seed);
  let ended = null;
  field.hooks.ended = (result) => {
    ended = result;
  };
  for (let t = 0; t < 3600 && !ended; t += step) {
    driver?.(step);
    if (!field.update(step)) break;
  }
  return ended;
}

const make = (profile = PROFILES.keyboard) => new Field({ buckets, profile, hooks: {} });

/* Every kind of player makes a game the server would accept. */
const players = [
  { name: "steady keyboard", profile: PROFILES.keyboard, cps: 4, reaction: 0.7, quitAt: 70 },
  { name: "quick keyboard", profile: PROFILES.keyboard, cps: 7, reaction: 0.45, quitAt: 120 },
  { name: "slow touch", profile: PROFILES.touch, cps: 2.5, reaction: 0.9, quitAt: 60 },
  { name: "gives up early", profile: PROFILES.keyboard, cps: 3, reaction: 1, quitAt: 15 },
];
const seed = "RACE42";
for (const p of players) {
  const field = make(p.profile);
  field.width = 390;
  field.play = { top: 0, bottom: 520 };
  const result = play(field, seed, bot(field, p));
  check(Boolean(result), `${p.name}: the game ends`);
  if (!result) continue;
  const reason = checkResult(result, result.log, result.durationMs + 800, isWord);
  check(reason === null, `${p.name}: checkResult accepts ${result.words} words, ${result.misses} misses, ${(result.durationMs / 1000).toFixed(0)} s, score ${result.score}${reason ? ` (refused: ${reason})` : ""}`);
}

/* Fields stepped as the host steps them: all together, in uneven catch up
   steps, with keys landing between them. Each log must still pass. */
{
  const fields = players.slice(0, 3).map((p) => ({ p, field: make(p.profile) }));
  const drivers = fields.map(({ p, field }) => {
    field.width = 390;
    field.play = { top: 0, bottom: 520 };
    field.reset(seed);
    field.hooks.ended = (result) => {
      field.finished = result;
    };
    return bot(field, p);
  });
  let now = 0;
  const rnd = (() => {
    let a = 7;
    return () => ((a = (a * 16807) % 2147483647) / 2147483647);
  })();
  while (fields.some(({ field }) => !field.finished) && now < 3600) {
    // A tick of 50 ms, now and then 400 ms late.
    const gap = rnd() < 0.05 ? 0.4 : 0.05;
    now += gap;
    fields.forEach(({ field }, i) => {
      let left = gap;
      while (left > 1e-6 && field.state.running && !field.state.over) {
        const step = Math.min(left, 1 / 30);
        drivers[i](step);
        field.update(step);
        left -= step;
      }
    });
  }
  for (const { p, field } of fields) {
    const result = field.finished;
    const reason = result && checkResult(result, result.log, result.durationMs + 800, isWord);
    check(Boolean(result) && reason === null, `${p.name}, stepped together in uneven steps: accepted${reason ? ` (refused: ${reason})` : ""}`);
  }
}

/* One seed, one rain: fields nobody types in deal the same words, however
   big their screens are. */
{
  const a = make();
  const b = make();
  a.width = 390;
  a.play = { top: 0, bottom: 520 };
  b.width = 1400;
  b.play = { top: 0, bottom: 900 };
  const wordsOf = (f) => {
    f.reset("SAMESEED");
    f.hooks.ended = () => {};
    const dealt = [];
    f.hooks.spawned = (d) => dealt.push(d.word);
    for (let t = 0; t < 40 && f.update(1 / 30); t += 1 / 30);
    return dealt.slice(0, 8).join(" ");
  };
  const first = wordsOf(a);
  check(first.length > 0 && first === wordsOf(b), `the same seed deals the same first words on any screen (${first})`);
  check(wordsOf(a) === first, "and again the second time");
}

/* A guest's field can be resized under it without losing its drops. */
{
  const f = make();
  f.width = 400;
  f.play = { top: 0, bottom: 500 };
  f.reset("RESIZE");
  for (let t = 0; t < 12; t += 1 / 30) f.update(1 / 30);
  const before = f.state.drops.map((d) => ((d.y + d.r) / 500).toFixed(3));
  f.resize(800, 1000);
  const after = f.state.drops.map((d) => ((d.y + d.r) / 1000).toFixed(3));
  check(before.length > 0 && before.join() === after.join(), "resizing keeps every drop at the same share of the way down");
}

/* Typing through the same entry points the host calls for a guest. */
{
  const f = make();
  f.width = 400;
  f.play = { top: 0, bottom: 500 };
  f.reset("TYPING");
  for (let t = 0; t < 3 && f.state.drops.length === 0; t += 1 / 30) f.update(1 / 30);
  const word = f.state.drops[0].word;
  [...word].slice(0, -1).forEach((c) => f.typeChar(c));
  check(f.state.input === word.slice(0, -1) && f.state.targetId === f.state.drops[0].id, "typing a word's start targets it");
  f.backspace();
  check(f.state.input === word.slice(0, -2), "backspace deletes a letter");
  f.applyTyped(word);
  check(f.state.words === 1 && f.state.score > 0 && f.state.input === "", "a whole word, as a swiped one arrives, pops it");
  f.typeChar("q");
  f.typeChar("q");
  check(!f.state.input.startsWith("qq"), "a start no word has is refused when the setting says so");
}

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
console.log("race ok");
