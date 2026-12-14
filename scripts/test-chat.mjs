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
import { makeChatHost } from "../main-site/js/chat-host.js";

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

// Wiring that cannot be exercised here without a browser.
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "main-site");
const race = readFileSync(join(root, "js", "race.js"), "utf8");
check(/case "chat":\s*hostChat\(seat, message\.text\)/.test(race), "the host handles guest chat");
check(/case "kicked"/.test(race) && /chatHost\.isBanned\(peer, sid\)/.test(race), "kicked is handled and a banned guest is refused on joining");
const sw = readFileSync(join(root, "sw.js"), "utf8");
check(["chat-core", "chat-host", "chat"].every((f) => sw.includes(`"/js/${f}.js"`)), "chat modules are precached");

if (failures) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nall chat checks passed");
