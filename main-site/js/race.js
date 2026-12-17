// Network races: two to four devices, each playing its own field of the same
// seeded rain, the highest score winning. One device hosts and shows a code, a
// link and a QR code; the others join with any of them. Pairing is js/net.js,
// per docs/STUN-p2p-spec.md, with the Cloudflare TURN fallback of
// docs/CFTURN-p2p-spec.md: a guest that cannot reach the host directly tries
// once more through the relay. Same wifi, or a hotspot from the host's phone,
// is still the most reliable way in.
//
// The host is authoritative and runs every field. Its device plays its own
// game in js/game.js and one more js/sim.js Field for each guest, all stepped
// together from one clock, so every game is made by the same code and no
// player's runs ahead. Guests send what they type; the host applies it and
// sends each guest a full snapshot of that guest's field on every change and
// 20 times a second, stamped with the host's clock. The guest carries the
// drops on from the stamp, so falling stays smooth through a stall, and shows
// a pop only when a snapshot says so.
//
// Messages, beyond the spec's hello, state, bye and full:
//
//   { type: "view", w, h, touch, ignore }    guest to host: the size of its
//                                            field and how it types
//   { type: "input", n, op, c?, text? }      guest to host: one key (op "key",
//                                            c a letter), "back", "clear" or
//                                            "text", the box as the device's
//                                            keyboard left it. n counts them
//   { type: "ping" }                         guest to host: the heartbeat
//   { type: "chat", text }                   guest to host: a chat line, raw
//   { type: "chat", from, name, text }       host to every guest, the sender
//                                            included: the line as cleaned and
//                                            rate limited by the host, under
//                                            the name on the host's own list
//   { type: "chatSlow" }                     host to one guest: too fast
//   { type: "kicked" }                       host to one guest: removed
//   { type: "result", race, ...game }        host to guest, when that guest's
//                                            game ends: the numbers and the log
//                                            the leaderboard replays
//   { type: "old" }                          host to guest: protocol mismatch
//   { type: "closed" }                       host to guest: the host stopped
//   { type: "host-reload" }                  host to all: its page is unloading,
//                                            hang up and rejoin the same code
//
// A guest's snapshot is `state`, with `n`, the last input applied, so the
// guest can lay the keys still in flight over the typing box the host last
// reported. See cleanState for its shape.
//
// Online matches survive a reload (js/resume.js): the tab remembers the match
// for 15 minutes, and after a reload the host hosts the same code again and a
// guest joins it again, both as an ordinary party. See "online matches" below.
//
// Leaderboard: every player's game can go on it as a solo one does. Each
// calls /api/run/start when the race starts, the host's field is the same
// js/sim.js the solo game plays, and its log is the format checkResult in
// js/rules.js replays. Party scores are never made on a field somebody else
// dealt: the host deals them all from one seed.

import { PROFILES } from "./rules.js";
import { makeSeed, cleanSeed } from "./seed.js";
import { Field } from "./sim.js";
import { getSettings } from "./settings.js";
import {
  CODE_LENGTH,
  Guest,
  Host,
  PROTOCOL_VERSION,
  RELAY_TIMEOUT_MS,
  generateCode,
  getRelayIceServers,
  isRelayed,
  isValidCode,
  normaliseCode,
} from "./net.js";
import { qrToSvg } from "./qr.js";
import { clientKey } from "./api.js";
import { MatchSearch, formatWait } from "./matchmaking.js";
import { clearMatch, loadMatch, saveMatch } from "./resume.js";
import { closeModal, hydrateIcons, openModal } from "./ui.js";
import { chatEnabled, cleanChat } from "./chat-core.js";
import { makeChatHost, saveBannedPids, restoreBannedPids, clearBannedPids } from "./chat-host.js";
import { clearChat, initChat, kickButton, notice as chatNotice, receive as chatReceive, setSession as chatSession } from "./chat.js";

const MAX_PLAYERS = 4;
const HOST_CODE_KEY = "wordrain.hostCode";
const LAST_CODE_KEY = "wordrain.lastCode";
const SID_KEY = "wordrain.sid";
// sessionStorage: the code that last needed the relay, so a reconnect in this
// tab goes straight to it instead of failing the direct path for 15 seconds.
const RELAY_KEY = "wordrain.relayCode";
// Relay credentials are fetched ahead while a slow direct attempt runs.
const PREFETCH_AFTER_MS = 5000;

const TICK_MS = 50; // 20 snapshots a second
const LOBBY_SNAPSHOT_MS = 250;
const PING_MS = 1000;
// Time, not missed snapshots: at 20 a second a few missed ones is an
// ordinary wifi stall, and a hidden host tab ticks no faster than once a second.
const GUEST_STALE_MS = 2000;
// No message this long: the host is gone, hang up and rejoin.
const HOST_DEAD_MS = 6000;
// A guest that lost the host keeps asking for the same code this long.
const REJOIN_FOR_MS = 120000;
const REJOIN_DELAYS = [1500, 3000, 5000];
const SILENT_GUEST_MS = 5000;
// The most game time one step may catch up, and the longest single step.
const MAX_CATCHUP_S = 3;
const STEP_S = 1 / 30;
const MAX_TYPED = 40;
const NAME_MAX = 20;
const VIEW_LIMITS = { w: [160, 4000], h: [120, 4000] };

const $ = (id) => document.getElementById(id);

/* ---- small helpers ---- */

const store = {
  get(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {
      // Not remembered.
    }
  },
  remove(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Nothing to forget.
    }
  },
};

const session = {
  get() {
    try {
      return sessionStorage.getItem(RELAY_KEY);
    } catch {
      return null;
    }
  },
  set(value) {
    try {
      sessionStorage.setItem(RELAY_KEY, value);
    } catch {
      // Not remembered: the next reconnect tries direct first.
    }
  },
  remove() {
    try {
      sessionStorage.removeItem(RELAY_KEY);
    } catch {
      // Nothing to forget.
    }
  },
};

// sessionStorage adapter for the host's banned player ids (js/chat-host.js).
const pidStore = {
  get(key) {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      // Not remembered: a reload then forgets the removals.
    }
  },
  remove(key) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Nothing to forget.
    }
  },
};

// The online match this tab is in, for a reload. Cleared by every way of
// leaving: Stop hosting, Leave, being removed, the host ending the race.
const tabStore = () => {
  try {
    return sessionStorage;
  } catch {
    return null;
  }
};
const rememberMatch = (m) => tabStore() && saveMatch(tabStore(), m);
const forgetMatch = () => tabStore() && clearMatch(tabStore());

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const int = (v, lo, hi, fallback = lo) => (Number.isInteger(v) && v >= lo && v <= hi ? v : fallback);
const num = (v, lo, hi, fallback = lo) => (Number.isFinite(v) ? clamp(v, lo, hi) : fallback);

// A name from another device: letters, digits, spaces, hyphens and
// underscores, as the leaderboard allows, and never shown as anything but text.
function cleanName(value, fallback = "") {
  const name = String(value ?? "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{N} _-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, NAME_MAX);
  return name || fallback;
}

// Kept in this browser, so a seat survives a reload.
function stableId() {
  let id = store.get(SID_KEY);
  if (!/^[A-Za-z0-9]{12}$/.test(id ?? "")) {
    const abc = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => abc[b % abc.length]).join("");
    store.set(SID_KEY, id);
  }
  return id;
}

// Names a player to the others in chat and to the mute and Remove buttons.
// Not the sid, which is what takes a seat back and must stay private.
function newUid() {
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => abc[b % abc.length]).join("");
}

const joinLink = (code) => `${location.origin}/join?id=${code}`;

function readStored(key) {
  const value = store.get(key);
  return isValidCode(value) ? normaliseCode(value) : null;
}

// A steady beat that a hidden tab cannot slow down: timers in a page are held
// to about once a second there, a worker's are not. Falls back to the page's.
function makeTicker(ms, fn) {
  try {
    const url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${ms});`], { type: "text/javascript" }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = fn;
    return () => worker.terminate();
  } catch {
    const id = setInterval(fn, ms);
    return () => clearInterval(id);
  }
}

// A standings order: score, then level, then who joined first.
const byScore = (a, b) => b.score - a.score || b.level - a.level || a.seat - b.seat;

/* ---- the screen ---- */

let game = null;
let role = null; // "host", "guest" or null
let code = "";
let wakeLock = null;

const STATUS_TEXT = {
  idle: "",
  connecting: "Connecting.",
  waiting: "Waiting for players. Joining works best on the same wifi, or on a hotspot from this device.",
  connected: "Connected.",
  dropped: "The connection dropped. Reconnecting.",
  unreachable:
    "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen.",
};

function setStatus(text, error = false) {
  const el = $("netStatus");
  el.textContent = text;
  el.classList.toggle("error", error);
}

function renderStatus(detail) {
  let text = detail.status === "error" ? detail.message : STATUS_TEXT[detail.status] ?? "";
  if (detail.relay && detail.status === "connecting") text = "Trying another route.";
  if (detail.relay && detail.status === "connected" && viaRelay) text = "Connected via relay.";
  setStatus(text, detail.status === "error" || detail.status === "unreachable");
  if (detail.status === "connected" || detail.status === "waiting") acquireWakeLock();
  if (detail.status === "idle") releaseWakeLock();
}

async function acquireWakeLock() {
  try {
    if (!wakeLock && "wakeLock" in navigator && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    }
  } catch {
    // Refused or unsupported: the screen may sleep, nothing else changes.
  }
}

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

// Which of the panel's three faces shows.
function showNetView(name) {
  for (const id of ["netChoose", "netSearch", "netHost", "netGuest"]) $(id).classList.toggle("hidden", id !== name);
  $("netBtn").classList.toggle("live", name !== "netChoose" && name !== "netSearch");
  renderMatchInfo(name);
}

function listPlayers(listEl, players, { kick = false } = {}) {
  listEl.replaceChildren(
    ...players.map((p) => {
      const li = document.createElement("li");
      if (!p.here) li.classList.add("away");
      const name = document.createElement("span");
      name.textContent = p.name;
      li.append(name);
      const notes = [p.you ? "you" : "", p.host ? "host" : "", p.here ? "" : "away"].filter(Boolean);
      if (notes.length) {
        const small = document.createElement("small");
        small.textContent = ` (${notes.join(", ")})`;
        name.append(small);
      }
      if (kick && p.uid && !p.you && !p.host && p.here) li.append(kickButton(p.uid, p.name));
      return li;
    })
  );
}

// The standings strip, over the field: everyone's live score, level and
// misses. Redrawn only when it changes, since the host asks 20 times a second.
let stripSignature = "";
function renderStrip(players, phase, linkNote = "") {
  const strip = $("raceStrip");
  const on = Boolean(game?.racing()) && players.length > 0;
  strip.classList.toggle("hidden", !on);
  if (!on) {
    stripSignature = "";
    return;
  }
  const ordered = [...players].sort(byScore);
  const signature = JSON.stringify([ordered, phase, linkNote]);
  if (signature === stripSignature) return;
  stripSignature = signature;
  $("raceStripList").replaceChildren(
    ...ordered.map((p, i) => {
      const li = document.createElement("li");
      li.classList.toggle("you", p.you);
      li.classList.toggle("out", p.out);
      const place = document.createElement("span");
      place.className = "rs-place";
      place.textContent = String(i + 1);
      const name = document.createElement("span");
      name.className = "rs-name";
      name.textContent = p.name;
      const stat = document.createElement("span");
      stat.className = "rs-stat";
      stat.textContent = p.left ? "left" : p.out ? `out, ${p.score}` : `${p.score}, L${p.level}, ${p.misses} miss`;
      li.append(place, name, stat);
      return li;
    })
  );
  $("raceLink").textContent = linkNote;
  $("raceLink").classList.toggle("hidden", !linkNote);
}

// The race on the game over panel: who is still playing, and finally who won.
let ownOut = false;
function renderResults(players, phase) {
  const box = $("raceResults");
  box.classList.toggle("hidden", !game?.racing() || !ownOut);
  if (!game?.racing() || !ownOut) return;
  const ordered = [...players].sort(byScore);
  $("raceList").replaceChildren(
    ...ordered.map((p, i) => {
      const li = document.createElement("li");
      li.classList.toggle("lead", phase === "over" && i === 0);
      const name = document.createElement("span");
      name.textContent = `${i + 1}. ${p.name}`;
      if (p.you) {
        const small = document.createElement("small");
        small.textContent = " (you)";
        name.append(small);
      }
      const stat = document.createElement("span");
      stat.textContent = `${p.score} points${p.out ? "" : ", still playing"}`;
      li.append(name, stat);
      return li;
    })
  );
  const winner = ordered[0];
  const tied = ordered.length > 1 && ordered[1].score === winner.score;
  if (phase === "over") {
    $("gameOverTitle").textContent = tied ? "A tie" : winner.you ? "You win" : `${winner.name} wins`;
    $("raceNote").textContent = "The race is over.";
  } else {
    $("gameOverTitle").textContent = "You are out";
    $("raceNote").textContent = "Waiting for the others to finish.";
  }
  $("raceAgainBtn").classList.toggle("hidden", !(role === "host" && phase === "over"));
  $("raceLeaveBtn").classList.remove("hidden");
}

function resetPanelForSolo() {
  ownOut = false;
  $("raceResults").classList.add("hidden");
  $("raceAgainBtn").classList.add("hidden");
  $("raceLeaveBtn").classList.add("hidden");
  $("gameOverTitle").textContent = "Game over";
  $("raceStrip").classList.add("hidden");
  stripSignature = "";
}

/* ---- host ---- */

let host = null;
let H = null; // the host's race
let retriedTaken = false;
let matchHost = false; // hosting under a code the server handed out
let reopened = false; // this party is an online match reopened after a reload
let reopening = null; // { since }: still waiting for the old page's code to free up
let stopTicker = null;
let lastLobbySend = 0;
let lastSilenceCheck = 0;
let dirty = false;

// Chat's host side: the filter and rate limit every line passes, and who has
// been removed from this session. A new one for every hosting session.
let chatHost = makeChatHost();

function freshRace() {
  return {
    phase: "lobby", // "lobby", "race" or "over"
    race: 0,
    seed: "",
    seats: [
      {
        sid: stableId(),
        uid: newUid(),
        name: cleanName(getSettings().name, "Player 1"),
        peer: null,
        here: true,
        left: false,
        heard: 0,
        field: null,
        view: { w: 800, h: 600, touch: false, ignore: true },
        ack: 0,
        rej: 0,
        last: 0,
        result: null,
      },
    ],
  };
}

const isHostSeat = (seat) => seat === H.seats[0];
const isOut = (seat) => seat.left || !seat.field || seat.field.state.over;

function standings(youIndex) {
  return H.seats.map((s, i) => {
    const st = s.field?.state;
    return {
      seat: i,
      uid: s.uid,
      name: s.name,
      score: st?.score ?? 0,
      level: st?.level ?? 1,
      misses: st?.misses ?? 0,
      out: H.phase !== "lobby" && isOut(s),
      left: s.left,
      here: s.here,
      host: i === 0,
      you: i === youIndex,
    };
  });
}

function startHosting(matchCode = null) {
  if (host) return;
  cancelSearch();
  role = "host";
  matchHost = matchCode !== null;
  if (!H) chatHost = makeChatHost();
  H ??= freshRace();
  // An online match hosts under the code the server handed out; the player's
  // own stored host code is left alone.
  code = matchCode ?? readStored(HOST_CODE_KEY) ?? generateCode();
  if (!matchCode) store.set(HOST_CODE_KEY, code);
  showHostCode();
  showNetView("netHost");
  renderHostLobby();

  const mine = new Host({ maxGuests: MAX_PLAYERS - 1 });
  host = mine;
  // Refused at hello, before a seat: by peer id, stable id or hidden player id.
  mine.screen = (peer, pid, metadata) => Boolean(H) && chatHost.isBanned(peer, cleanSid(metadata?.sid), pid);
  // The same code reopened after a reload keeps its bans; any other code starts clean.
  restoreBannedPids(pidStore, code, chatHost);
  if (chatHost.pids().length) saveBannedPids(pidStore, code, chatHost);
  else clearBannedPids(pidStore);
  mine.addEventListener("status", ({ detail }) => {
    if (host !== mine) return;
    if (detail.taken && reopening) {
      // The page before the reload may still hold the code at the broker.
      retryReopen();
      return;
    }
    if (detail.taken && online) {
      matchFailed("That match's code is already in use.");
      return;
    }
    if (detail.taken && !retriedTaken) {
      // Another tab holds it, or the broker has not let go of it yet.
      retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting") retriedTaken = false;
    if (reopening && detail.status !== "connecting") reopening = null;
    renderStatus(detail);
  });
  mine.addEventListener("join", ({ detail }) => guestJoined(detail.id, detail.metadata));
  mine.addEventListener("leave", ({ detail }) => guestGone(detail.id));
  mine.addEventListener("message", ({ detail }) => hostMessage(detail.message, detail.from));
  stopTicker = makeTicker(TICK_MS, hostTick);

  mine.start(code).catch(() => {
    if (host === mine) renderStatus({ status: "error", message: "Could not load pairing. Check your connection." });
  });
}

function stopHosting({ tellGuests = true } = {}) {
  if (tellGuests) host?.send({ type: "closed" });
  stopTicker?.();
  stopTicker = null;
  const old = host;
  host = null;
  // A moment for `closed` to leave before the links go.
  if (old) setTimeout(() => old.close(), tellGuests ? 250 : 0);
  H = null;
  role = null;
  matchHost = false;
  reopening = null;
  reopened = false;
  forgetMatch();
  clearBannedPids(pidStore);
  clearChat();
  endOnline();
  releaseWakeLock();
  game?.endRace();
  resetPanelForSolo();
  showNetView("netChoose");
  $("netBtn").classList.remove("live");
  setStatus("");
}

function restartWithFreshCode() {
  // A new code retires the old one, and the guests on it go: the lobby
  // starts again with the host alone. Not while a race is on.
  // An online match's code is the match's: the players have it.
  if (H?.phase === "race" || online || matchHost) return;
  if (H) H.seats = H.seats.slice(0, 1);
  const old = host;
  host = null;
  stopTicker?.();
  stopTicker = null;
  old?.close();
  store.remove(HOST_CODE_KEY);
  startHosting();
}

function showHostCode() {
  const link = joinLink(code);
  $("netCode").textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
  $("netLink").textContent = link.replace(/^https?:\/\//, "");
  $("netLink").href = link;
  $("netQr").innerHTML = qrToSvg(link);
}

function renderHostLobby() {
  if (!H) return;
  const players = standings(0).map((p) => ({ ...p, here: p.here }));
  listPlayers($("netPlayers"), players, { kick: true });
  updateChat();
  $("netResumeNote").textContent = `Reopened your game. Players can rejoin with code ${code}.`;
  $("netResumeNote").classList.toggle("hidden", !reopened);
  const here = H.seats.filter((s) => s.here).length;
  $("netCount").textContent = `${H.seats.length} of ${MAX_PLAYERS} players`;
  const racing = H.phase === "race";
  $("netStartBtn").disabled = here < 2 || racing;
  $("netStartLabel").textContent = H.phase === "over" ? "Race again" : "Start race";
  $("netStartNote").textContent = racing
    ? "A race is under way."
    : here < 2
      ? "Waiting for at least one more player."
      : "";
}

const cleanSid = (sid) => (typeof sid === "string" && /^[A-Za-z0-9]{8,32}$/.test(sid) ? sid : "");

function guestJoined(peer, metadata) {
  if (!H) return;
  const sid = cleanSid(metadata?.sid);
  const name = cleanName(metadata?.name);
  if (chatHost.isBanned(peer, sid, host.playerIdOf(peer))) {
    host.send({ type: "kicked" }, peer);
    const link = host.links.get(peer);
    setTimeout(() => link && host?.drop(link), 300);
    return;
  }
  let seat = sid ? H.seats.find((s, i) => i > 0 && s.sid === sid) : null;
  if (seat) {
    seat.peer = peer;
    seat.hid = host.playerIdOf(peer) || seat.hid;
    seat.here = true;
    seat.heard = performance.now();
  } else if (sid && H.phase !== "race" && H.seats.length < MAX_PLAYERS) {
    seat = {
      sid,
      hid: host.playerIdOf(peer),
      uid: newUid(),
      name: name || `Player ${H.seats.length + 1}`,
      peer,
      here: true,
      left: false,
      heard: performance.now(),
      field: null,
      view: { w: 800, h: 600, touch: false, ignore: true },
      ack: 0,
      rej: 0,
      last: 0,
      result: null,
    };
    H.seats.push(seat);
  } else {
    // No seat: the race has started, or the four are taken.
    host.send({ type: "full", why: H.phase === "race" ? "started" : "full" }, peer);
    const link = host.links.get(peer);
    setTimeout(() => link && host?.drop(link), 300);
    return;
  }
  renderHostLobby();
  sendState(seat);
  checkAutoStart();
}

function guestGone(peer) {
  const seat = H?.seats.find((s, i) => i > 0 && s.peer === peer);
  if (!seat) return;
  seat.peer = null;
  seat.here = false;
  // A seat in the lobby is only a name on a list; in a race it keeps its
  // field, which goes on being played, so a guest can come back to it.
  if (H.phase !== "race") H.seats.splice(H.seats.indexOf(seat), 1);
  renderHostLobby();
}

function guestLeft(seat) {
  seat.peer = null;
  seat.here = false;
  seat.left = true;
  if (H.phase !== "race") H.seats.splice(H.seats.indexOf(seat), 1);
  else if (seat.field) {
    seat.field.state.running = false;
    seat.field.state.over = true;
  }
  renderHostLobby();
}

function hostMessage(message, from) {
  if (!H) return;
  const seat = H.seats.find((s, i) => i > 0 && s.peer === from);
  if (!seat) return;
  seat.heard = performance.now();

  switch (message.type) {
    case "hello":
      if (message.v !== PROTOCOL_VERSION) {
        host.send({ type: "old" }, from);
        return;
      }
      sendState(seat);
      if (seat.result) host.send({ type: "result", race: H.race, ...seat.result }, from);
      return;
    case "view":
      applyView(seat, message);
      return;
    case "input":
      applyInput(seat, message);
      return;
    case "chat":
      hostChat(seat, message.text);
      return;
    case "bye":
      guestLeft(seat);
      return;
    default:
      // ping, and anything this build does not know: ignored, never thrown on.
      return;
  }
}

function applyView(seat, m) {
  const view = {
    w: Math.round(num(m.w, ...VIEW_LIMITS.w, 800)),
    h: Math.round(num(m.h, ...VIEW_LIMITS.h, 600)),
    touch: m.touch === true,
    ignore: m.ignore !== false,
  };
  seat.view = view;
  const f = seat.field;
  if (f && !isHostSeat(seat)) {
    advance(performance.now());
    f.resize(view.w, view.h);
    f.profile = view.touch ? PROFILES.touch : PROFILES.keyboard;
  }
}

function applyInput(seat, m) {
  const f = seat.field;
  if (H.phase !== "race" || !f || isHostSeat(seat) || f.state.over) return;
  const n = int(m.n, 1, 1e9, 0);
  if (n <= seat.ack) return;
  // Everything to now first, so the key lands on the field as it is now.
  advance(performance.now());
  switch (m.op) {
    case "key":
      if (typeof m.c === "string" && /^[a-z]$/.test(m.c)) f.typeChar(m.c);
      break;
    case "back":
      f.backspace();
      break;
    case "clear":
      f.clearInput();
      break;
    case "text": {
      const text = String(m.text ?? "").toLowerCase().replace(/[^a-z]/g, "").slice(0, MAX_TYPED);
      if (text !== f.state.input) f.applyTyped(text);
      break;
    }
    default:
      break;
  }
  seat.ack = n;
  markDirty();
}

// A snapshot soon, but once for a burst of changes.
function markDirty() {
  if (dirty) return;
  dirty = true;
  queueMicrotask(() => {
    dirty = false;
    sendAll();
  });
}

function guestField(seat, seed) {
  const f = new Field({
    buckets: game.field.buckets,
    ignoreWrong: () => seat.view.ignore,
    profile: seat.view.touch ? PROFILES.touch : PROFILES.keyboard,
    hooks: {
      stats: markDirty,
      buffer: markDirty,
      reject: () => {
        seat.rej = (seat.rej + 1) % 1000000;
        markDirty();
      },
      ended: (finished) => {
        seat.result = finished;
        if (seat.peer) host?.send({ type: "result", race: H.race, ...finished }, seat.peer);
        markDirty();
      },
    },
  });
  f.width = seat.view.w;
  f.play = { top: 0, bottom: seat.view.h };
  f.reset(seed);
  return f;
}

function startRace() {
  if (!H || H.phase === "race") return;
  H.seats = H.seats.filter((s, i) => i === 0 || (s.here && !s.left));
  if (H.seats.length < 2) return;
  if (online) {
    clearInterval(online.timer);
    online.timer = null;
    online.started = true;
  }
  const seed = makeSeed();
  H.race += 1;
  H.seed = seed;
  H.phase = "race";
  ownOut = false;
  resetPanelForSolo();
  // The host's own game first: the same seed, and a run of its own.
  game.beginHostRace({ seed, advance, hooks: { out: onHostOut } });
  const now = performance.now();
  H.seats.forEach((seat, i) => {
    seat.last = now;
    seat.ack = 0;
    seat.rej = 0;
    seat.result = null;
    seat.left = false;
    seat.field = i === 0 ? game.field : guestField(seat, seed);
  });
  closeModal("netModal");
  renderHostLobby();
  sendAll();
}

// Every field moves on to `now`, together. Called from the host's own frame
// loop and from the tick, which a hidden tab cannot slow.
function advance(now) {
  if (!H || H.phase !== "race") return;
  for (const seat of H.seats) {
    const f = seat.field;
    if (!f || now <= seat.last) continue;
    let dt = Math.min(MAX_CATCHUP_S, (now - seat.last) / 1000);
    seat.last = now;
    while (dt > 1e-6 && f.state.running && !f.state.over) {
      const step = Math.min(dt, STEP_S);
      f.update(step);
      dt -= step;
    }
  }
  if (H.seats.every(isOut)) finishRace();
}

function finishRace() {
  if (H.phase !== "race") return;
  H.phase = "over";
  renderHostLobby();
  sendAll();
  renderHostRaceUi();
}

function onHostOut() {
  ownOut = true;
  renderHostRaceUi();
}

function renderHostRaceUi() {
  if (!H) return;
  const players = standings(0);
  renderStrip(players, H.phase, "");
  renderResults(players, H.phase);
}

function hostTick() {
  if (!H) return;
  const now = performance.now();
  advance(now);
  if (!H) return;

  if (H.phase === "race") {
    sendAll();
    renderHostRaceUi();
  } else if (now - lastLobbySend > LOBBY_SNAPSHOT_MS) {
    lastLobbySend = now;
    sendAll();
  }

  // A guest silent this long has gone, whatever the channel says.
  if (now - lastSilenceCheck > 500) {
    lastSilenceCheck = now;
    H.seats.forEach((s, i) => {
      if (i > 0 && s.peer && now - s.heard > SILENT_GUEST_MS) {
        const link = host?.links.get(s.peer);
        if (link) host.drop(link);
        guestGone(s.peer);
      }
    });
  }
}

function sendAll() {
  if (!H || !host) return;
  H.seats.forEach((s, i) => {
    if (i > 0 && s.peer) sendState(s);
  });
}

const round = (v, places) => {
  const k = 10 ** places;
  return Math.round(v * k) / k;
};

function sendState(seat) {
  if (!host || !H || !seat.peer) return;
  const i = H.seats.indexOf(seat);
  const f = seat.field;
  const message = {
    type: "state",
    v: PROTOCOL_VERSION,
    ph: H.phase,
    race: H.race,
    t: Math.round(performance.now()),
    you: i,
    n: seat.ack,
    rej: seat.rej,
    pl: H.seats.map((s, k) => {
      const st = s.field?.state;
      return [s.name, st?.score ?? 0, st?.level ?? 1, st?.misses ?? 0, H.phase !== "lobby" && isOut(s) ? 1 : 0, s.here ? 1 : 0, s.left ? 1 : 0, s.uid];
    }),
  };
  if (f && H.phase !== "lobby") {
    const st = f.state;
    const height = f.playHeight();
    message.seed = H.seed;
    message.me = {
      sc: st.score,
      lv: st.level,
      wd: st.words,
      mi: st.misses,
      in: st.input,
      tg: st.targetId,
      w: round(st.waterLevel, 4),
      wt: round(st.waterTarget, 4),
      fs: f.profile.fallSeconds,
      over: st.over ? 1 : 0,
      tm: round(st.time, 2),
    };
    message.d = st.over
      ? []
      : st.drops
          .filter((d) => !d.dead)
          .map((d) => [d.id, d.word, round(d.x / f.width, 4), round((d.y - f.play.top + d.r) / height, 5), round(d.mult, 3), d.isDouble ? 1 : 0]);
  }
  host.send(message, seat.peer);
}

/* ---- guest ---- */

let guest = null;
let mine = null; // the guest's view of the race, see enterRace
let lastHeard = 0;
let rejoins = 0;
let wasConnected = false;
let rejoinSince = 0;
let rejoinTimer = null;
let hostGoneAt = 0;
let timers = [];
let guestPlayers = []; // the last roster the host sent, for chat

// Joining follows docs/CFTURN-p2p-spec.md: a direct, STUN only attempt first,
// and if that reports unreachable, one more attempt through the Cloudflare
// relay. The guest stays "connecting" across the switch. A relay that cannot
// be had (switched off, rate limited, offline) ends in the same unreachable
// message as the STUN only build.
let mode = "direct"; // "direct" | "relay"
let attemptId = 0;
let viaRelay = false;
let prefetch = null;
let prefetchTimer = null;

// `forceRelay` skips the direct attempt, for testing from the console.
export async function join(input, { forceRelay = false, rejoin = false } = {}) {
  const c = normaliseCode(input);
  if (!isValidCode(c)) {
    setStatus(`A code is ${CODE_LENGTH} characters.`, true);
    const field = $("netJoinInput");
    field.classList.remove("shake");
    void field.offsetWidth;
    field.classList.add("shake");
    field.focus();
    return;
  }
  cancelSearch();
  if (role === "host") stopHosting();
  if (role !== "guest" || code !== c) rejoins = 0;
  if (!rejoin) resetRejoin();
  // Joining some other code: the remembered match is not this tab's any more.
  const remembered = tabStore() && loadMatch(tabStore());
  if (remembered && remembered.code !== c) forgetMatch();
  role = "guest";
  code = c;
  showNetView("netGuest");
  $("netGuestLabel").textContent = `Code ${c.slice(0, 3)} ${c.slice(3)}`;
  if (!mine) listPlayers($("netGuestPlayers"), []);
  setStatus(navigator.onLine === false ? "Network games need a connection to pair." : "Connecting.");
  // Skip the direct attempt if this code needed the relay last time.
  await attempt(forceRelay || session.get() === c ? "relay" : "direct");
}

function resetRejoin() {
  clearTimeout(rejoinTimer);
  wasConnected = false;
  rejoinSince = 0;
  hostGoneAt = 0;
  rejoins = 0;
}

// Ask for the same code again, backing off, for about two minutes. False
// when it is time to give up.
function scheduleRejoin(g) {
  if (role !== "guest" || guest !== g) return false;
  const now = Date.now();
  rejoinSince ||= now;
  if (now - rejoinSince > REJOIN_FOR_MS) return false;
  const c = code;
  const delay = REJOIN_DELAYS[Math.min(rejoins, REJOIN_DELAYS.length - 1)];
  rejoins++;
  clearTimeout(rejoinTimer);
  rejoinTimer = setTimeout(() => role === "guest" && code === c && join(c, { rejoin: true }), delay);
  return true;
}

// The host is gone or silent: hang up the dead link and keep trying.
function hostGone() {
  const g = guest;
  if (role !== "guest" || !g) return;
  hostGoneAt ||= Date.now();
  g.close();
  if (!scheduleRejoin(g)) giveUpRejoin();
  else {
    setStatus("Host disconnected. Reconnecting.");
    if (mine?.latest) renderStrip(mine.latest.pl, mine.latest.ph, linkNote());
  }
}

// Out of tries: the menu, with the code filled in to try again.
function giveUpRejoin() {
  const c = code;
  leaveGuest("Host disconnected. Could not reconnect. Try the code again.");
  $("netJoinInput").value = c;
}

async function attempt(next) {
  const id = ++attemptId;
  mode = next;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  const old = guest;
  guest = null;
  old?.close();

  let iceServers; // undefined: STUN only
  if (mode === "relay") {
    renderStatus({ status: "connecting", relay: true });
    const pending = prefetch;
    prefetch = null;
    iceServers = await (pending || getRelayIceServers());
    if (id !== attemptId || role !== "guest") return; // left, or superseded
    if (!iceServers) {
      // Relay unavailable: reported exactly as the STUN only build does.
      renderStatus({ status: "unreachable", relay: true });
      return;
    }
  }

  const g = new Guest();
  guest = g;
  g.addEventListener("status", ({ detail }) => {
    if (guest === g) onGuestStatus(g, { ...detail, relay: mode === "relay" });
  });
  g.addEventListener("message", ({ detail }) => {
    if (guest === g) onGuestMessage(detail.message);
  });

  try {
    await g.connect(code, { sid: stableId(), name: cleanName(getSettings().name) }, {
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    store.set(LAST_CODE_KEY, code);
  } catch {
    if (guest !== g) return;
    renderStatus({ status: "error", message: "Could not load pairing. Check your connection." });
  }
}

function onGuestStatus(g, detail) {
  if (detail.status === "connecting" && mode === "direct") {
    // Warm the relay credentials while a slow direct attempt is still running.
    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest === g && g.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  } else if (detail.status !== "connecting") {
    clearTimeout(prefetchTimer);
  }

  // The direct path failed: one retry through the relay, never more. The
  // user sees "connecting" throughout, never this unreachable.
  if (detail.status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  // An online match: the host may not have registered with the broker yet.
  if (online?.role === "guest" && !online.started && (detail.status === "error" || detail.status === "unreachable")) {
    const waited = performance.now() - online.since;
    if (detail.type === "peer-unavailable" && waited < JOIN_GIVE_UP_MS) {
      setStatus("Connecting to the host.");
      clearTimeout(online.retry);
      online.retry = setTimeout(() => {
        if (online && role === "guest" && guest === g) join(code);
      }, JOIN_RETRY_MS);
      return;
    }
    renderStatus(detail);
    if (online.resumed) {
      // A reopened match is an ordinary party: the normal error, and no
      // "match not started" box, nor a way back into matchmaking.
      forgetMatch();
      endOnline();
      return;
    }
    matchFailed();
    return;
  }

  // Lost the host mid-game: peer-unavailable just means it has not
  // registered again yet. Keep asking.
  if ((detail.status === "error" || detail.status === "unreachable") && wasConnected) {
    hostGoneAt ||= Date.now();
    if (scheduleRejoin(g)) {
      renderStatus({ status: "dropped" });
      if (mine?.latest) renderStrip(mine.latest.pl, mine.latest.ph, linkNote());
    } else giveUpRejoin();
    return;
  }

  renderStatus(detail);
  updateChat();
  if (detail.status === "connected") {
    rejoins = 0;
    rejoinSince = 0;
    hostGoneAt = 0;
    wasConnected = true;
    if (online) online.started = true;
    // Back in a reopened match: from here on, an ordinary guest.
    if (online?.resumed) endOnline();
    prefetch = null;
    lastHeard = performance.now();
    if (mine) mine.offset = null;
    if (detail.relay) session.set(code);
    else session.remove();
    sendView(true);
    // A relay attempt keeps the STUN entries, so a direct pair can still win.
    if (detail.relay) {
      isRelayed(g.link).then((yes) => {
        if (guest !== g || g.status !== "connected") return;
        viaRelay = yes;
        renderStatus({ status: "connected", relay: yes });
      });
    }
  }
  // Back by itself after a drop, backing off for a couple of minutes.
  if (detail.status === "dropped") {
    hostGoneAt ||= Date.now();
    if (!scheduleRejoin(g)) giveUpRejoin();
  }
}

function leaveGuest(notice = "") {
  clearTimeout(rejoinTimer);
  wasConnected = false;
  rejoinSince = 0;
  hostGoneAt = 0;
  attemptId++;
  clearTimeout(prefetchTimer);
  prefetch = null;
  guest?.leave();
  guest = null;
  role = null;
  mine = null;
  guestPlayers = [];
  forgetMatch();
  clearChat();
  endOnline();
  timers.forEach(clearInterval);
  timers = [];
  store.remove(LAST_CODE_KEY);
  session.remove();
  releaseWakeLock();
  game?.endRace();
  resetPanelForSolo();
  showNetView("netChoose");
  // Told, rather than dropped into a fresh game with no word why.
  if (notice) {
    openNet();
    setStatus(notice);
  }
}

// The guest's side of an inbound snapshot, checked before anything uses it.
function cleanState(m) {
  if (m.ph !== "lobby" && m.ph !== "race" && m.ph !== "over") return null;
  if (!Array.isArray(m.pl) || !m.pl.length || m.pl.length > MAX_PLAYERS) return null;
  const you = int(m.you, 0, m.pl.length - 1, -1);
  if (you < 0) return null;
  const snap = {
    ph: m.ph,
    race: int(m.race, 0, 1e6, 0),
    t: num(m.t, 0, 1e13, 0),
    you,
    n: int(m.n, 0, 1e9, 0),
    rej: int(m.rej, 0, 1e9, 0),
    pl: m.pl.map((p, i) => ({
      seat: i,
      name: cleanName(Array.isArray(p) ? p[0] : "", `Player ${i + 1}`),
      score: int(p?.[1], 0, 1e8, 0),
      level: int(p?.[2], 1, 1e4, 1),
      misses: int(p?.[3], 0, 1e6, 0),
      out: p?.[4] === 1,
      here: p?.[5] === 1,
      left: p?.[6] === 1,
      uid: typeof p?.[7] === "string" && /^[A-Za-z0-9]{4,12}$/.test(p[7]) ? p[7] : "",
      host: i === 0,
      you: i === you,
    })),
    seed: cleanSeed(m.seed).slice(0, 24),
    me: null,
    d: [],
  };
  if (m.ph !== "lobby" && m.me && typeof m.me === "object") {
    const me = m.me;
    snap.me = {
      score: int(me.sc, 0, 1e8, 0),
      level: int(me.lv, 1, 1e4, 1),
      words: int(me.wd, 0, 1e6, 0),
      misses: int(me.mi, 0, 1e6, 0),
      input: typeof me.in === "string" && /^[a-z]{0,40}$/.test(me.in) ? me.in : "",
      target: Number.isInteger(me.tg) ? me.tg : null,
      water: num(me.w, 0, 1, 0),
      waterTarget: num(me.wt, 0, 1, 0),
      fall: num(me.fs, 10, 200, 36),
      over: me.over === 1,
      time: num(me.tm, 0, 1e6, 0),
    };
    if (Array.isArray(m.d)) {
      for (const d of m.d.slice(0, 120)) {
        if (!Array.isArray(d) || typeof d[1] !== "string" || !/^[a-z]{1,40}$/.test(d[1])) continue;
        snap.d.push({
          id: int(d[0], 0, 1e9, 0),
          word: d[1],
          x: num(d[2], 0, 1, 0.5),
          p: num(d[3], -1, 3, 0),
          m: num(d[4], 0, 6, 1),
          dbl: d[5] === 1,
        });
      }
    }
  }
  return snap;
}

// A guest's game as the host reports it, for the leaderboard to replay.
function cleanResult(m) {
  const log = [];
  if (!Array.isArray(m.log) || m.log.length > 20000) return null;
  for (const e of m.log) {
    if (!Array.isArray(e) || e.length !== 5 || typeof e[2] !== "string" || !/^[a-z]{1,40}$/.test(e[2])) return null;
    if (![e[0], e[1], e[3], e[4]].every((n) => Number.isInteger(n) && n >= 0 && n < 1e9)) return null;
    log.push([e[0], e[1], e[2], e[3], e[4]]);
  }
  const numbers = [m.score, m.level, m.words, m.misses, m.durationMs];
  if (!numbers.every((n) => Number.isInteger(n) && n >= 0 && n < 1e9)) return null;
  return { score: m.score, level: m.level, words: m.words, misses: m.misses, durationMs: m.durationMs, log };
}

function onGuestMessage(message) {
  lastHeard = performance.now();
  switch (message.type) {
    case "state": {
      const snap = cleanState(message);
      if (snap) onSnapshot(snap);
      return;
    }
    case "result": {
      if (!mine || message.race !== mine.race || mine.ended) return;
      const finished = cleanResult(message);
      if (!finished) return;
      mine.ended = true;
      game.remoteEnded(finished);
      return;
    }
    case "full": {
      const text =
        message.why === "started"
          ? "That race has already started. Join when it is back in the lobby."
          : "This race is full: four players at most.";
      leaveGuest(text);
      setStatus(text, true);
      return;
    }
    case "old": {
      const text = "The host's device is on a different version. Reload both and try again.";
      leaveGuest(text);
      setStatus(text, true);
      return;
    }
    case "closed":
      leaveGuest("Host left the game.");
      return;
    case "host-reload":
      hostGone();
      return;
    case "kicked": {
      const text = "The host removed you from the game.";
      leaveGuest(text);
      setStatus(text, true);
      return;
    }
    case "chat": {
      if (typeof message.text !== "string" || typeof message.from !== "string" || message.from.length > 12) return;
      const text = cleanChat(message.text);
      if (text === null) return;
      chatReceive({ from: message.from, name: cleanName(message.name, "Player"), text, self: message.from === guestSelf() });
      return;
    }
    case "chatSlow":
      chatNotice("Slow down a little.");
      return;
    default:
      return;
  }
}

function applyOp(typed, op) {
  switch (op.op) {
    case "key":
      return typed.length < MAX_TYPED ? typed + op.c : typed;
    case "back":
      return typed.slice(0, -1);
    case "clear":
      return "";
    default:
      return op.text;
  }
}

function onSnapshot(snap) {
  if (mine && snap.race < mine.race) return;
  const players = snap.pl;
  guestPlayers = players;
  updateChat();

  if (snap.ph === "lobby" || !snap.me) {
    // Before the first race, or this player joined after one ended.
    listPlayers($("netGuestPlayers"), players);
    $("netGuestCount").textContent = `${players.length} of ${MAX_PLAYERS} players`;
    if (!game.racing()) {
      setStatus(`Connected${viaRelay ? " via relay" : ""}. Waiting for the host to start.`);
    }
    return;
  }
  // A race this page is not in yet: its start, or a page that came back.
  if (!mine || mine.race !== snap.race) enterRace(snap);
  const m = mine;

  const sample = performance.now() - snap.t;
  m.offset = m.offset === null ? sample : sample < m.offset ? sample : m.offset + (sample - m.offset) * 0.01;
  splashes(m.latest, snap);
  m.latest = snap;
  if (snap.rej !== m.rej) {
    if (snap.rej > m.rej) game.rejectKey();
    m.rej = snap.rej;
  }
  // The keys the host has not got to yet, laid over what it reports.
  m.pending = m.pending.filter((p) => p.n > snap.n);
  m.typed = m.pending.reduce(applyOp, snap.me.input);
  game.mirror({ score: snap.me.score, level: snap.me.level, misses: snap.me.misses, words: snap.me.words });
  game.renderBuffer();

  renderStrip(players, snap.ph, linkNote());
  renderResults(players, snap.ph);
}

// Drops in the last snapshot and not in this one were popped or landed. The
// misses the score line gained went to the lowest of them.
function splashes(before, now) {
  if (!before?.me || !now.me || before.race !== now.race) return;
  const here = new Set(now.d.map((d) => d.id));
  const gone = before.d.filter((d) => !here.has(d.id)).sort((a, b) => b.p - a.p);
  const missed = Math.max(0, now.me.misses - before.me.misses);
  gone.slice(0, 8).forEach((d, i) => game.splashAt(d.x, d.p, i < missed));
}

function linkNote() {
  if (guest?.status !== "connected") {
    if (hostGoneAt) return "Host disconnected. Reconnecting.";
    return mode === "relay" ? "Reconnecting. Trying another route." : "Reconnecting.";
  }
  if (performance.now() - lastHeard > GUEST_STALE_MS) return "The connection looks stale.";
  return viaRelay ? "Connected via relay." : "";
}

// This page joins a race: a fresh one, or one it was part of before a reload.
function enterRace(snap) {
  const resume = snap.me.time > 1.5;
  mine = {
    race: snap.race,
    offset: null,
    latest: null,
    seq: 0,
    pending: [],
    typed: "",
    rej: snap.rej,
    ended: false,
  };
  const m = mine;
  ownOut = false;
  resetPanelForSolo();
  closeModal("netModal");

  const send = (op) => {
    if (m.ended || mine !== m || guest?.status !== "connected") return;
    const entry = { ...op, n: ++m.seq };
    m.pending.push(entry);
    m.typed = applyOp(m.typed, entry);
    guest.send({ type: "input", ...entry });
    game.renderBuffer();
  };

  game.attachRemote({
    seed: snap.seed,
    resume,
    hooks: { out: onGuestOut },
    handlers: {
      key: (c) => send({ op: "key", c }),
      back: () => send({ op: "back" }),
      clear: () => send({ op: "clear" }),
      text: (text) => send({ op: "text", text: text.slice(0, MAX_TYPED) }),
      typed: () => m.typed,
      // The drops and water as they are by now: the last snapshot, carried on
      // from the host's stamp at the pace each drop fell.
      view: (now) => {
        const s = m.latest;
        if (!s) return { drops: [], target: null, water: 0 };
        const dt = s.me.over ? 0 : clamp((now - m.offset - s.t) / 1000, 0, 0.6);
        return {
          drops: s.d.map((d) => ({ ...d, p: d.p + (d.m / s.me.fall) * dt })),
          target: s.me.target,
          water: s.me.waterTarget + (s.me.water - s.me.waterTarget) * Math.exp(-dt / 0.8),
        };
      },
    },
  });
}

function onGuestOut() {
  ownOut = true;
  const s = mine?.latest;
  if (s) renderResults(s.pl, s.ph);
}

function sendView(force = false) {
  if (role !== "guest" || guest?.status !== "connected" || !game) return;
  const view = game.geometry();
  const key = JSON.stringify(view);
  if (!force && key === sendView.last) return;
  sendView.last = key;
  guest.send({ type: "view", ...view });
}

/* ---- chat ---- */

const guestSelf = () => guestPlayers.find((p) => p.you)?.uid ?? "";

// Chat shows while this device is in a game with somebody else.
function updateChat() {
  // Only what chat shows, so a score changing does not redraw it.
  const roster = (list) => list.map((p) => ({ uid: p.uid, name: p.name, you: p.you, host: p.host, here: p.here, left: p.left }));
  if (role === "host" && H) {
    chatSession({
      active: H.seats.some((s, i) => i > 0 && s.here && !s.left),
      players: roster(standings(0)),
      canKick: true,
    });
  } else if (role === "guest") {
    chatSession({ active: guest?.status === "connected" && guestPlayers.length > 1, players: roster(guestPlayers), canKick: false });
  } else {
    chatSession({ active: false });
  }
}

// A line from this device. The guest's goes to the host, which sends it back
// to everyone, this device included; the host's goes through the same filter
// and limit as everybody's.
function sendChat(text) {
  if (!chatEnabled()) return;
  if (role === "host" && H) hostChat(H.seats[0], text);
  else if (role === "guest") guest?.send({ type: "chat", text });
}

// The host takes a raw line from a seat (a guest's, or its own), and relays it.
// Relays even when the host has chat off for itself.
function hostChat(seat, raw) {
  if (!host || !H) return;
  const r = chatHost.accept(seat.uid, raw);
  if (!r.ok) {
    if (r.reason === "slow") {
      if (isHostSeat(seat)) chatNotice("Slow down a little.");
      else if (seat.peer) host.send({ type: "chatSlow" }, seat.peer);
    }
    return;
  }
  host.send({ type: "chat", from: seat.uid, name: seat.name, text: r.text });
  chatReceive({ from: seat.uid, name: seat.name, text: r.text, self: isHostSeat(seat) });
}

// Host only: remove a guest, and refuse them for the rest of this session.
function kickGuest(uid) {
  if (role !== "host" || !H || !host) return;
  const seat = H.seats.find((s, i) => i > 0 && s.uid === uid);
  if (!seat) return;
  const peer = seat.peer;
  chatHost.ban(peer, seat.sid, seat.hid);
  saveBannedPids(pidStore, code, chatHost);
  chatHost.forget(seat.uid);
  if (peer) host.send({ type: "kicked" }, peer);
  const name = seat.name;
  // As a guest leaving: its seat goes in the lobby, its field ends in a race.
  guestLeft(seat);
  chatNotice(`${name} was removed`);
  // A moment for `kicked` to leave before the link goes.
  setTimeout(() => {
    const link = peer && host?.links.get(peer);
    if (link) host.drop(link);
  }, 250);
}

/* ---- online matches ---- */

// "Find a match": js/matchmaking.js pairs strangers who picked the same size,
// then the longest waiting one hosts under the code the server hands out and
// the rest join it, through the same pairing as any code.
const MATCH_HOST_WAIT_MS = 30000; // host: start at full size, or with two or more after this
const JOIN_RETRY_MS = 2000;
const JOIN_GIVE_UP_MS = 20000;
const MATCH_SETTINGS = { mode: "Word race" };

let search = null;
let online = null; // { role, size, players, settings, since, timer, retry, started, failed }

function cancelSearch(backToChoose = false) {
  if (!search) return;
  search.cancel();
  search = null;
  if (backToChoose && $("netSearch").classList.contains("hidden") === false) showNetView("netChoose");
}

function endOnline() {
  if (!online) return;
  clearInterval(online.timer);
  clearTimeout(online.retry);
  online = null;
  renderMatchInfo("netChoose");
}

function renderMatchInfo(view) {
  const box = $("netMatch");
  if (!online || view === "netChoose" || view === "netSearch") {
    box.classList.add("hidden");
    return;
  }
  box.classList.remove("hidden");
  $("netMatchTitle").textContent = online.failed ? "Match not started" : "Match found";
  listPlayers(
    $("netMatchPlayers"),
    online.players.map((p) => ({ name: p.name || "Player", host: p.host, here: true, you: false }))
  );
  const opts = Object.entries(online.settings).map(([k, v]) => `${k}: ${v}`);
  $("netMatchOptions").textContent = opts.length ? `Host's options: ${opts.join(", ")}` : "";
  $("netAgainBtn").classList.toggle("hidden", !online.failed);
}

function findMatch() {
  if (role) return;
  cancelSearch();
  const size = int(Number($("netSizeSelect").value), 2, MAX_PLAYERS, MAX_PLAYERS);
  const s = new MatchSearch({
    clientKey: clientKey(),
    size,
    code: generateCode(),
    name: cleanName(getSettings().name),
    settings: MATCH_SETTINGS,
  });
  search = s;
  s.addEventListener("status", ({ detail }) => {
    if (search !== s) return;
    $("netSearchText").textContent = `Searching for players… ${formatWait(detail.waitedMs)}`;
    $("netSearchCount").textContent =
      detail.searching > 0 ? `${detail.searching} other${detail.searching === 1 ? " is" : "s are"} searching.` : "No one else yet.";
  });
  s.addEventListener("matched", ({ detail }) => {
    if (search !== s) return;
    search = null;
    onMatched(detail);
  });
  s.addEventListener("error", ({ detail }) => {
    if (search !== s) return;
    search = null;
    showNetView("netChoose");
    setStatus(detail.message, true);
  });
  $("netSearchText").textContent = "Searching for players… 0:00";
  $("netSearchCount").textContent = "";
  setStatus("");
  showNetView("netSearch");
  s.start();
}

function searchAgain() {
  const was = online?.role === "host" ? "host" : "guest";
  if (was === "host") stopHosting();
  else leaveGuest();
  showNetView("netChoose");
  findMatch();
}

function onMatched(detail) {
  if (!isValidCode(detail.code)) {
    showNetView("netChoose");
    setStatus("The match could not start. Try again.", true);
    return;
  }
  online = {
    role: detail.role,
    size: detail.size,
    players: detail.players,
    settings: detail.settings,
    since: performance.now(),
    timer: null,
    retry: null,
    started: false,
    failed: false,
  };
  rememberMatch({ role: detail.role, code: detail.code, size: detail.size, players: detail.players, settings: detail.settings });
  if (detail.role === "host") {
    startHosting(detail.code);
    online.timer = setInterval(checkAutoStart, 500);
  } else {
    join(detail.code);
  }
}

// Host: go at full size, or after 30 s with at least two; alone then, give up.
function checkAutoStart() {
  if (!online || online.role !== "host" || online.started || !H || H.phase !== "lobby") return;
  const here = H.seats.filter((s) => s.here && !s.left).length;
  const waited = performance.now() - online.since;
  if (here >= online.size || (waited >= MATCH_HOST_WAIT_MS && here >= 2)) startRace();
  else if (waited >= MATCH_HOST_WAIT_MS) matchFailed("Nobody joined the match.");
}

function matchFailed(message = "") {
  if (!online) return;
  clearInterval(online.timer);
  online.timer = null;
  online.failed = true;
  forgetMatch();
  if (online.role === "host") {
    host?.close();
    host = null;
    stopTicker?.();
    stopTicker = null;
  }
  if (message) setStatus(message, true);
  renderMatchInfo("netHost");
  $("netMatch").classList.remove("hidden");
}

/* ---- reopening an online match after a reload ---- */

// This tab was in an online match when it reloaded (js/resume.js). It is not
// searched for again: the host hosts the same code and the guests join it,
// as for any party. The host starts the race by hand; there is no timer.
const REOPEN_FOR_MS = JOIN_GIVE_UP_MS;

// So a reload hosts this code again, like a reopened online match.
function keepPartyForReload() {
  const base = tabStore() && loadMatch(tabStore());
  if (base?.role === "host" && base.code === code) return;
  rememberMatch({ role: "host", code, size: MAX_PLAYERS, players: [], settings: {} });
}

function resumeOnlineMatch() {
  if (role || !tabStore()) return;
  const m = loadMatch(tabStore());
  if (!m) return;
  game.pause();
  if (m.role === "host") {
    reopened = true;
    reopening = { since: performance.now() };
    startHosting(m.code);
    setStatus("Reopening your game.");
  } else {
    // The host may be reloading too: the match flow's own retry covers it.
    online = {
      role: "guest",
      size: m.size,
      players: m.players,
      settings: m.settings,
      since: performance.now(),
      timer: null,
      retry: null,
      started: false,
      failed: false,
      resumed: true,
    };
    join(m.code);
  }
  openNet();
}

// The code is still held by the page that was reloaded, or the broker has not
// let go of it: the same code again in a couple of seconds, for 20 seconds.
function retryReopen() {
  const waited = performance.now() - reopening.since;
  const old = host;
  host = null;
  stopTicker?.();
  stopTicker = null;
  old?.close();
  if (waited >= REOPEN_FOR_MS) {
    reopening = null;
    renderStatus({ status: "error", message: "Could not reopen your game. Its code is still in use." });
    forgetMatch();
    reopened = false;
    return;
  }
  setStatus("Reopening your game.");
  setTimeout(() => {
    if (role === "host" && !host && reopening) startHosting(code);
  }, JOIN_RETRY_MS);
}

/* ---- the panel ---- */

function leave() {
  if (role === "host") {
    // The race is everyone's: ending it takes a second tap.
    if (H?.phase === "race" && !leave.armed) {
      leave.armed = true;
      for (const id of ["netStopLabel", "raceLeaveLabel"]) $(id).textContent = "Tap again to end the race";
      setTimeout(() => {
        leave.armed = false;
        $("netStopLabel").textContent = "Stop hosting";
        $("raceLeaveLabel").textContent = "Leave race";
      }, 3000);
      return;
    }
    leave.armed = false;
    $("netStopLabel").textContent = "Stop hosting";
    $("raceLeaveLabel").textContent = "Leave race";
    if (!matchHost) store.remove(HOST_CODE_KEY);
    stopHosting();
  } else if (role === "guest") {
    leaveGuest();
  }
  closeModal("netModal");
  $("gameOverOverlay").classList.add("hidden");
}

export function openNet() {
  if (role === "host") {
    renderHostLobby();
    showNetView("netHost");
  } else if (role === "guest") {
    showNetView("netGuest");
  } else {
    showNetView("netChoose");
    if (!$("netJoinInput").value) $("netJoinInput").value = readStored(LAST_CODE_KEY) ?? "";
    setStatus(navigator.onLine === false ? "Network games need a connection to pair." : "");
  }
  openModal("netModal");
}

// A link, /join?id=CODE, opens the panel with the code in and joins it.
// `?id=` alone only fills the code in.
export function openFromLocation() {
  const id = normaliseCode(new URLSearchParams(location.search).get("id"));
  const onJoinPath = location.pathname === "/join";
  if (!onJoinPath && !id) return;
  if (onJoinPath) history.replaceState(null, "", "/");
  game.pause();
  openNet();
  if (id) $("netJoinInput").value = id;
  if (onJoinPath && isValidCode(id)) join(id);
}

export function initRace({ game: g }) {
  game = g;
  hydrateIcons($("netModal"));
  initChat({ onSend: sendChat, onKick: kickGuest });

  $("netBtn").addEventListener("click", () => {
    g.pause();
    openNet();
  });
  $("netHostBtn").addEventListener("click", () => startHosting());
  $("netFindForm").addEventListener("submit", (e) => {
    e.preventDefault();
    findMatch();
  });
  $("netSearchCancelBtn").addEventListener("click", () => {
    cancelSearch();
    showNetView("netChoose");
    setStatus("");
  });
  $("netAgainBtn").addEventListener("click", searchAgain);
  // Closing the panel ends a search that has not found anyone.
  new MutationObserver(() => {
    if ($("netModal").classList.contains("hidden")) cancelSearch(true);
  }).observe($("netModal"), { attributes: true, attributeFilter: ["class"] });
  $("netJoinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    join($("netJoinInput").value);
  });
  $("netJoinInput").addEventListener("input", (e) => {
    const c = normaliseCode(e.target.value);
    if (c !== e.target.value) e.target.value = c;
  });
  $("netJoinInput").addEventListener("animationend", (e) => e.target.classList.remove("shake"));
  $("netStartBtn").addEventListener("click", startRace);
  $("netNewCodeBtn").addEventListener("click", () => role === "host" && restartWithFreshCode());
  $("netCopyBtn").addEventListener("click", async () => {
    const label = $("netCopyLabel");
    try {
      await navigator.clipboard.writeText(joinLink(code));
      label.textContent = "Copied";
    } catch {
      label.textContent = "Copy failed";
    }
    setTimeout(() => {
      label.textContent = "Copy link";
    }, 2000);
  });
  $("netStopBtn").addEventListener("click", leave);
  $("netGuestLeaveBtn").addEventListener("click", leave);
  $("raceLeaveBtn").addEventListener("click", leave);
  $("raceAgainBtn").addEventListener("click", startRace);

  // The guest's heartbeat, which doubles as the check on its own view of
  // the host's silence; and its size, which the host plays its game by.
  setInterval(() => {
    if (role !== "guest") return;
    // A host that stopped sending is gone.
    if (guest?.status === "connected" && lastHeard && performance.now() - lastHeard > HOST_DEAD_MS) hostGone();
    sendView();
    if (mine?.latest) renderStrip(mine.latest.pl, mine.latest.ph, linkNote());
  }, 500);
  setInterval(() => role === "guest" && guest?.status === "connected" && guest.send({ type: "ping" }), PING_MS);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role) acquireWakeLock();
    // Back from the background with a channel that died meanwhile.
    if (role === "guest" && guest?.status === "dropped") join(code, { rejoin: true });
  });

  // Reloading or leaving: tell the guests, so they rejoin instead of freezing.
  window.addEventListener("pagehide", () => {
    if (role !== "host" || !host) return;
    if (H && (H.phase === "race" || H.seats.some((x, i) => i > 0 && x.peer))) keepPartyForReload();
    else if (!online) forgetMatch();
    host.send({ type: "host-reload" });
  });

  const remembered = readStored(LAST_CODE_KEY);
  if (remembered) $("netJoinInput").value = remembered;

  resumeOnlineMatch();
}

export const inRace = () => role !== null;
