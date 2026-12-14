#!/usr/bin/env node
// Live chat's rules, without the DOM: the GFTV word filter, the length and
// link rules, the host's rate limit, and who stays removed after a kick.
// The wire and the screen are js/race.js and js/chat.js; the host's relay
// checks are js/chat-host.js.
//
// Run: node scripts/test-chat.mjs

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHAT_MAX, QUICK_CHAT, cleanChat, makeRateLimit } from "../main-site/js/chat-core.js";
import { pathToFileURL } from "node:url";
import { BANNED_PIDS_KEY, clearBannedPids, makeChatHost, restoreBannedPids, saveBannedPids } from "../main-site/js/chat-host.js";
import { getPlayerId, validPlayerId } from "../main-site/js/player-id.js";
import { Host } from "../main-site/js/net.js";

let failures = 0;
const check = (ok, what) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

// cleanChat
check(cleanChat("hello there") === "hello there", "plain text passes");
check(cleanChat(42) === null && cleanChat(null) === null && cleanChat({}) === null, "non strings are dropped");
check(cleanChat("   \n\t ") === null, "blank is dropped");
check(cleanChat("  lots   of\nspace ") === "lots of space", "whitespace is squeezed");
check(!/fuck/i.test(cleanChat("fuuuuck you")), "a bad word is masked, even stretched");
check(!/shit/i.test(cleanChat("sh1t happens")), "look-alike digits are read");
check(cleanChat("classic assessment") === "classic assessment", "harmless words that contain a short bad one pass");
check(cleanChat("pass the ass") !== "pass the ass", "a whole-word match is masked");
check(cleanChat("visit www.evil.com now") === "visit [link] now", "a link is replaced");
check(cleanChat("see https://x.y/z") === "see [link]", "a url is replaced");
check(cleanChat("x".repeat(500)).length === CHAT_MAX, `cut to ${CHAT_MAX}`);
check(cleanChat("a‮b​c") === "a b c", "bidi and zero-width characters become spaces");
check(QUICK_CHAT.every((q) => cleanChat(q) === q), "every quick chat survives the filter");
check(cleanChat("<img src=x onerror=alert(1)>") === "<img src=x onerror=alert(1)>", "markup is left as text, for textContent to show");

// rate limit: 3 in 5 s
const r = makeRateLimit();
check([0, 1, 2, 3].map((i) => r.allow("a", 1000 + i)).join() === "true,true,true,false", "three in five seconds, then refused");
check(r.allow("b", 1004) === true, "another sender has its own allowance");
check(r.allow("a", 6001) === true, "the window slides");

// the host's checks
const h = makeChatHost();
check(h.accept("s1", 7).reason === "invalid", "host drops a non string");
check(h.accept("s1", "y".repeat(5000)).reason === "invalid", "host drops an oversized one");
check(h.accept("s1", "hi", 100).ok && h.accept("s1", "hi", 101).ok && h.accept("s1", "hi", 102).ok, "host relays three");
const slow = h.accept("s1", "hi", 103);
check(!slow.ok && slow.reason === "slow", "the fourth in a window is slow");
check(h.accept("s2", "hello", 103).text === "hello", "other seats are not slowed");
for (let i = 0; i < 20; i += 1) h.accept("s3", "   ", 200 + i);
check(h.accept("s3", "ok", 300).ok, "dropped messages do not use up the allowance");
check(h.accept("s2", "fuck", 9000).text !== "fuck", "host relays the cleaned text, not the raw");

// kick: refused by connection id and by the stable id
check(!h.isBanned("peerA", "sidA"), "not banned before");
h.ban("peerA", "sidA");
check(h.isBanned("peerA", "other"), "refused by the connection id");
check(h.isBanned("peerB", "sidA"), "refused by the stable id on a new connection");
check(!h.isBanned("peerB", "sidB") && !h.isBanned("peerB", ""), "others are not refused");
check(!makeChatHost().isBanned("peerA", "sidA"), "a new session starts clean");

// The hidden player id.
const mem = new Map();
globalThis.localStorage = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };
const id1 = getPlayerId();
check(validPlayerId(id1) === id1 && getPlayerId() === id1, "player id is stable across calls");
check(mem.get("uwugames.playerId") === id1 && id1 !== mem.get("wordrain.id"), "stored under its own key");
mem.set("uwugames.playerId", "junk!");
const fresh = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "main-site", "js", "player-id.js")).href + "?junk");
const id2 = fresh.getPlayerId();
check(fresh.validPlayerId(id2) && mem.get("uwugames.playerId") === id2, "junk in storage makes a new id");
check([undefined, null, 5, {}, "short", "x".repeat(65), "has space 12345", "bad/chars!!"].every((b) => validPlayerId(b) === null), "bad ids rejected");

// A banned pid is refused with a new peer id and a new stable id.
const hp = makeChatHost();
hp.ban("peerA", "sidAAAAAAAA", "aaaaaaaa-1111");
check(hp.isBanned("peerNEW", "sidNEWNEWNEW", "aaaaaaaa-1111"), "banned pid refused under new peer and sid");
check(!hp.isBanned("peerNEW", "sidNEWNEWNEW", "bbbbbbbb-2222") && !hp.isBanned("peerNEW", "", undefined), "other pids fine");
hp.ban("peerB", "", "bad pid!");
check(hp.pids().length === 1, "invalid pid never stored");
for (let i = 0; i < 60; i++) hp.ban("", "", "pid-" + String(i).padStart(6, "0"));
check(hp.pids().length === 50 && !hp.pids().includes("pid-000000") && hp.pids().includes("pid-000059"), "pid bans capped at 50");

// Bans survive a host reload on the same code only.
const store = new Map();
const storage = { get: (k) => store.get(k) ?? null, set: (k, v) => store.set(k, v), remove: (k) => store.delete(k) };
const h3 = makeChatHost();
h3.ban("peerA", "sidAAAAAAAA", "aaaaaaaa-1111");
saveBannedPids(storage, "ABC123", h3);
const reloaded = makeChatHost();
restoreBannedPids(storage, "ABC123", reloaded);
check(reloaded.isBanned("peerNEW", "", "aaaaaaaa-1111"), "ban restored for the same code");
const other = makeChatHost();
restoreBannedPids(storage, "OTHER1", other);
check(other.pids().length === 0, "not restored for another code");
store.set(BANNED_PIDS_KEY, "not json");
const junk = makeChatHost();
restoreBannedPids(storage, "ABC123", junk);
check(junk.pids().length === 0, "junk storage restores nothing");
clearBannedPids(storage);
check(store.size === 0, "cleared");

// The real Host: a banned pid is refused under a new peer id before it takes
// a seat or pushes anybody out.
{
  const fakeLink = (peer, metadata) => {
    const handlers = {};
    return { peer, metadata, sent: [], closed: false, on: (e, f) => (handlers[e] = f), send(m) { this.sent.push(m); }, close() { this.closed = true; }, emit: (e, d) => handlers[e]?.(d) };
  };
  const h = new Host({ maxGuests: 3 });
  const joins = [];
  h.addEventListener("join", (e) => joins.push(e.detail.id));
  const ch = makeChatHost();
  h.screen = (peer, pid, md) => ch.isBanned(peer, md?.sid, pid);
  const connect = (peer, hello, metadata = {}) => {
    const l = fakeLink(peer, metadata);
    h.bindLink(l);
    l.emit("open");
    l.emit("data", hello);
    return l;
  };
  connect("p1", { type: "hello", v: 2, pid: "badbadbad-01" }, { sid: "sidBADBADBAD" });
  const ok = connect("p2", { type: "hello", v: 2, pid: "okokokok-02" }, { sid: "sidOKOKOKOK" });
  check([...h.links.keys()].join() === "p1,p2" && h.playerIdOf("p1") === "badbadbad-01", "guests seated on hello");
  ch.ban("p1", "sidBADBADBAD", h.playerIdOf("p1"));
  const back = connect("p3", { type: "hello", v: 2, pid: "badbadbad-01" }, { sid: "sidFRESHFRESH" });
  check(back.sent.at(-1)?.type === "kicked" && back.closed && !h.links.has("p3"), "banned pid refused under a new peer and sid");
  check(!ok.closed && h.links.has("p2") && joins.join() === "p1,p2", "no join event for it, nobody pushed out");
  const silent = fakeLink("p4", {});
  h.bindLink(silent);
  silent.emit("open");
  silent.emit("data", { type: "input", op: "key", c: "a" });
  check(!h.links.has("p4"), "no seat before hello");
  h.close();
}

// Wiring that cannot be exercised here without a browser.
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site");
const race = readFileSync(join(root, "js", "race.js"), "utf8");
check(/case "chat":\s*hostChat\(seat, message\.text\)/.test(race), "the host handles guest chat");
check(/case "kicked"/.test(race) && /chatHost\.isBanned\(peer, sid, host\.playerIdOf\(peer\)\)/.test(race), "kicked is handled and a banned guest is refused on joining");
const sw = readFileSync(join(root, "sw.js"), "utf8");
check(["chat-core", "chat-host", "chat", "player-id"].every((f) => sw.includes(`"/js/${f}.js"`)), "chat modules are precached");

if (failures) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall chat checks passed");
