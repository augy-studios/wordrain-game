// One Word Rain field, with no DOM: its drops, typing, water and log. The
// rules are rules.js and the words are words.js; this is the game loop that
// ties them together. js/game.js draws a field and feeds it keys, and the
// host of a network race (js/race.js) runs one more for each guest with no
// screen at all, so every player's game is made by the same code.
//
// Everything that touches the page goes out through `hooks`, which a headless
// field simply leaves empty. Sizes come from `play` and `width`, which the
// owner keeps in step with the screen, in pixels.

import {
  FIRST_SPAWN_MS,
  PROFILES,
  WATER_EASE_SECONDS,
  WATER_FULL,
  doubleChance,
  levelAt,
  spawnIntervalMs,
  speedMultiplier,
  waterAfter,
  wordScore,
} from "./rules.js";
import { seededRandom } from "./seed.js";
import { FALLBACK_WORDS, createWordPicker, normalizeWords } from "./words.js";

export const MAX_DROPS = 100;
export const BASE_RADIUS = 18;
export const PILL_HEIGHT = 24;
export const PILL_GAP = 4;
export const PILL_PAD = 8;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const between = (random, a, b) => a + random() * (b - a);

export const lowest = (drops) => drops.reduce((best, d) => (!best || d.y > best.y ? d : best), null);

// A word's width in pixels when nothing can measure it: a headless field's
// stand-in for the canvas, only used to keep drops off the edges.
export const roughWidth = (word) => word.length * 8.4;

export class Drop {
  constructor(field, word, isDouble, random) {
    const { state, play } = field;
    this.field = field;
    this.id = field.nextId++;
    this.spawnedAt = Math.floor(state.time * 1000);
    this.word = word;
    this.isDouble = isDouble;
    this.r = BASE_RADIUS * (isDouble ? 2 : 1);
    // Fixed at spawn, so a drop keeps the pace it started with.
    this.mult = speedMultiplier(state.time, state.level) * (isDouble ? 0.95 : 1);
    this.drift = between(random, -10, 10);
    this.dead = false;
    this.measure();
    const half = this.halfWidth();
    // Drawn even on a screen too narrow to use it, so the stream stays in step.
    const across = random();
    const { width } = field;
    this.x = width > half * 2 ? half + across * (width - half * 2) : width / 2;
    this.y = play.top - this.r;
  }

  measure() {
    this.textWidth = this.field.measure(this.word);
  }

  pillWidth() {
    return this.textWidth + PILL_PAD * 2;
  }

  halfWidth() {
    return Math.max(this.r * 1.1, this.pillWidth() / 2) + 6;
  }

  // The lowest point of the drop and its word, which is what meets the water.
  bottom() {
    return this.y + this.r + PILL_GAP + PILL_HEIGHT;
  }

  update(dt) {
    const field = this.field;
    const { state, width } = field;
    this.y += (field.playHeight() / field.profile.fallSeconds) * this.mult * dt;
    this.x += Math.sin((state.time + this.id) * 0.6) * 10 * dt + this.drift * dt * 0.15;
    const half = this.halfWidth();
    this.x = width > half * 2 ? clamp(this.x, half, width - half) : width / 2;
    if (this.bottom() >= field.waterTop()) {
      this.dead = true;
      field.onMiss(this);
    }
  }
}

export class Field {
  // `buckets` are the words by length (words.js's normalizeWords), `measure`
  // a word's pixel width, `ignoreWrong` a function giving the setting that
  // refuses a letter no word starts with.
  constructor({ buckets, measure = roughWidth, hooks = {}, ignoreWrong = () => true, profile = PROFILES.keyboard } = {}) {
    this.measure = measure;
    this.hooks = hooks;
    this.ignoreWrong = ignoreWrong;
    this.profile = profile;
    this.width = 800;
    this.play = { top: 0, bottom: 600 };
    this.nextId = 1;
    this.state = {};

    // Swapped for each drop's own stream in spawnDrop.
    this.wordRandom = Math.random;
    this.buckets = buckets ?? normalizeWords({ words: FALLBACK_WORDS });
    this.words = createWordPicker(this.buckets, () => this.wordRandom());
    this.reset("0");
  }

  loadWords(buckets) {
    this.buckets = buckets;
    this.words.load(buckets);
  }

  playHeight() {
    return Math.max(1, this.play.bottom - this.play.top);
  }

  waterTop() {
    return this.play.bottom - this.playHeight() * this.state.waterLevel;
  }

  // For a field with no screen of its own: a new size, with every drop
  // keeping its place across and down, as a share of the field.
  resize(width, height) {
    const oldWidth = this.width;
    const oldHeight = this.playHeight();
    const { top } = this.play;
    if (width === oldWidth && height === oldHeight) return;
    for (const d of this.state.drops ?? []) {
      const across = d.x / oldWidth;
      const fall = (d.y - top + d.r) / oldHeight;
      d.measure();
      d.x = across * width;
      d.y = top - d.r + fall * height;
    }
    this.width = width;
    this.play = { top, bottom: top + height };
  }

  // A new game from a seed. `extra` is any state the owner keeps alongside.
  reset(seed, extra = {}) {
    this.nextId = 1;
    this.words.reset();
    Object.assign(this.state, {
      seed,
      spawned: 0,
      running: true,
      over: false,
      overAt: 0,
      score: 0,
      misses: 0,
      words: 0,
      level: 1,
      time: 0,
      input: "",
      targetId: null,
      // Primed so the first drop comes in under a second.
      spawnTimer: spawnIntervalMs(this.profile, 0, 1) - FIRST_SPAWN_MS,
      waterLevel: 0,
      waterTarget: 0,
      wavePhase: 0,
      drops: [],
      log: [],
      ...extra,
    });
  }

  hook(name, ...args) {
    this.hooks[name]?.(...args);
  }

  /* ---- Drops ---- */

  // Each drop draws from streams of its own, keyed on the seed and its place
  // in the game, rather than one stream for the whole game. The word picker
  // draws more or fewer numbers depending on what is still falling, which
  // depends on the typing; with one stream, a single word popped sooner would
  // change every drop after it.
  spawnDrop() {
    const { state } = this;
    if (state.drops.length >= MAX_DROPS) return;
    const n = state.spawned++;
    this.wordRandom = seededRandom(`${state.seed}/${n}/word`);
    const word = this.words.next({
      time: state.time,
      falling: state.drops.filter((d) => !d.dead).map((d) => d.word),
    });
    const random = seededRandom(`${state.seed}/${n}`);
    const drop = new Drop(this, word, random() < doubleChance(state.time, state.level), random);
    state.drops.push(drop);
    this.hook("spawned", drop);
  }

  /* ---- Scoring ---- */

  // Every drop popped or landed, for the leaderboard API to replay. The
  // format is rules.js's checkResult. Floored to the millisecond, so the
  // level worked out from it is the level the game was on.
  record(drop, hit) {
    const { state } = this;
    state.log.push([drop.spawnedAt, Math.floor(state.time * 1000), drop.word, hit ? 1 : 0, drop.isDouble ? 1 : 0]);
  }

  named(drop) {
    return `${drop.isDouble ? "double " : ""}"${drop.word}"`;
  }

  onMiss(drop) {
    const { state } = this;
    this.record(drop, false);
    const typing = drop.id === state.targetId && state.input;
    this.hook("note", "miss", `Missed ${this.named(drop)}${typing ? ` with "${state.input}" typed` : ""}`, {
      bad: true,
      x: drop.x,
      y: this.waterTop(),
    });
    state.misses += 1;
    state.waterTarget = waterAfter(state.waterTarget, false, drop.isDouble);
    this.hook("splash", drop.x, this.waterTop(), true);
    this.hook("stats");
  }

  pop(drop) {
    const { state } = this;
    this.record(drop, true);
    const points = wordScore(drop.word.length, drop.isDouble, state.level);
    this.hook("note", "pop", `Popped ${this.named(drop)}, +${points}`, { x: drop.x, y: drop.y });
    drop.dead = true;
    state.drops = state.drops.filter((d) => d !== drop);
    state.words += 1;
    state.score += points;
    state.waterTarget = waterAfter(state.waterTarget, true, drop.isDouble);
    this.hook("splash", drop.x, drop.y, false);
    state.input = "";
    state.targetId = null;
    this.hook("buffer");
    this.hook("stats");
  }

  /* ---- Typing ---- */

  // The target is the lowest drop starting with what has been typed, and its
  // progress is always the length of the buffer. Holding progress on the drop
  // instead is what broke the old game: when the target moved to another
  // drop with the same first letters, its count stayed at nought and the
  // word could never be finished.
  refreshTarget({ clearIfLost = false } = {}) {
    const { state } = this;
    const hadTarget = state.targetId !== null;
    const best = state.input ? lowest(state.drops.filter((d) => !d.dead && d.word.startsWith(state.input))) : null;
    state.targetId = best ? best.id : null;
    // The word being typed reached the water: start fresh rather than keep a
    // buffer that now matches nothing.
    if (clearIfLost && hadTarget && !best && state.input) {
      state.input = "";
      this.hook("buffer");
    }
  }

  // What has been typed is now `next`: one more letter from a key, or
  // anything at all from the device's keyboard, which can swipe or suggest
  // a whole word, delete several letters, or autocorrect. A word matched in
  // full pops; a start that matches nothing is refused when the setting says
  // so, and the typing box goes back to what it was.
  applyTyped(next) {
    const { state } = this;
    if (!state.running || state.over) return;
    const live = state.drops.filter((d) => !d.dead);

    const exact = lowest(live.filter((d) => d.word === next));
    if (exact) {
      this.pop(exact);
      return;
    }
    if (next && !live.some((d) => d.word.startsWith(next)) && this.ignoreWrong()) {
      this.hook("note", "refused", `No word starts "${next}", so it was ignored`, { bad: true });
      this.hook("reject");
      this.hook("buffer");
      return;
    }
    this.noteTyping(next);
    state.input = next;
    this.refreshTarget();
    this.hook("buffer");
  }

  // The replay's line for the typing box going from what it holds to
  // `next`. A start no falling word has is a mistake.
  noteTyping(next) {
    const { state } = this;
    const from = state.input;
    const text = next.startsWith(from)
      ? `Typed "${next}"`
      : from.startsWith(next)
        ? next ? `Deleted back to "${next}"` : `Deleted "${from}"`
        : `Changed "${from}" to "${next}"`;
    const fits = !next || state.drops.some((d) => !d.dead && d.word.startsWith(next));
    this.hook("note", "type", fits ? text : `${text}, which starts no word`, { bad: !fits });
  }

  typeChar(c) {
    this.applyTyped(this.state.input + c);
  }

  backspace() {
    const { state } = this;
    if (!state.running || state.over || !state.input) return;
    this.noteTyping(state.input.slice(0, -1));
    state.input = state.input.slice(0, -1);
    this.refreshTarget();
    this.hook("buffer");
  }

  clearInput() {
    const { state } = this;
    if (state.over) return;
    if (state.input) this.hook("note", "type", `Cleared "${state.input}"`);
    state.input = "";
    state.targetId = null;
    this.hook("buffer");
  }

  /* ---- The loop ---- */

  // Moves the game on by `dt` seconds. False once the water is full and the
  // game has ended.
  update(dt) {
    const { state } = this;
    state.time += dt;

    const level = levelAt(state.time);
    if (level !== state.level) {
      state.level = level;
      this.hook("note", "level", `Level ${level}`);
      this.hook("stats");
    }

    state.spawnTimer += dt * 1000;
    if (state.spawnTimer >= spawnIntervalMs(this.profile, state.time, state.level)) {
      state.spawnTimer = 0;
      this.spawnDrop();
    }

    for (const d of state.drops) d.update(dt);
    state.drops = state.drops.filter((d) => !d.dead);

    const k = 1 - Math.exp(-dt / WATER_EASE_SECONDS);
    state.waterLevel += (state.waterTarget - state.waterLevel) * k;
    if (state.waterTarget >= 1 && state.waterLevel >= WATER_FULL) {
      this.finish();
      return false;
    }

    this.refreshTarget({ clearIfLost: true });
    return true;
  }

  finish() {
    const { state } = this;
    state.running = false;
    state.over = true;
    state.overAt = performance.now();
    this.hook("note", "end", "The water is full: game over", { bad: true });
    this.hook("ended", this.result());
  }

  // The finished game, in the shape the leaderboard takes.
  result() {
    const { state } = this;
    return {
      score: state.score,
      level: state.level,
      words: state.words,
      misses: state.misses,
      durationMs: Math.round(state.time * 1000),
      log: state.log,
    };
  }
}
