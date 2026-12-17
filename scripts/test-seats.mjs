#!/usr/bin/env node
// Tests which links the host seats: a returning guest replaces its own link
// at the cap, anyone else past the cap is told the game is full.
//
// Run: node scripts/test-seats.mjs

let failures = 0;
function check(label, ok) {
  if (!ok) {
    failures++;
    console.error(`  FAIL ${label}`);
  }
}

class FakeLink {
  constructor(peer, metadata) { this.peer = peer; this.metadata = metadata; this.h = {}; this.sent = []; this.closed = false; }
  on(e, f) { this.h[e] = f; }
  send(m) { this.sent.push(m); }
  close() { if (!this.closed) { this.closed = true; this.h.close?.(); } }
}
class FakePeer {
  constructor() { FakePeer.last = this; this.h = {}; }
  on(e, f) { this.h[e] = f; }
  once(e, f) { this.h[e] = f; }
  destroy() {}
}
globalThis.window = { Peer: FakePeer };
const net = await import("../main-site/js/net.js");

// Open the link and say hello, as a guest does.
const dial = (peer, sid) => {
  const l = new FakeLink(peer, sid ? { sid } : undefined);
  FakePeer.last.h.connection(l);
  l.h.open?.();
  l.h.data?.({ type: "hello", v: net.PROTOCOL_VERSION });
  return l;
};

const seat = (held, key, maxGuests = 1) => net.seatDecision({ maxGuests, held, key }).action;
check("same key replaces", seat([{ id: "x", key: "k1" }], "k1") === "replace");
check("other key at the cap is full", seat([{ id: "x", key: "k1" }], "k2") === "full");
check("no key at the cap is full", seat([{ id: "x", key: "k1" }], undefined) === "full");
check("free seat is taken", seat([{ id: "x", key: "k1" }], "k2", 2) === "seat");

const host = new net.Host({ maxGuests: 2 });
await host.start("ABCDEF");
const a1 = dial("a1", "SIDAAAAAAAAA");
const b1 = dial("b1", "SIDBBBBBBBBB");
check("two guests seated", host.links.size === 2);
const c1 = dial("c1", "SIDCCCCCCCCC");
check("third device told full, others untouched", c1.sent[0]?.type === "full" && c1.closed && !a1.closed && !b1.closed && host.links.size === 2);
const a2 = dial("a2", "SIDAAAAAAAAA");
check("returning guest replaces its own link", a1.closed && !b1.closed && host.links.get("a2") === a2 && !host.links.has("a1"));
const old = dial("o1", undefined);
check("newcomer with no id at the cap is full", old.sent[0]?.type === "full");

if (failures) {
  console.error(`${failures} seat check(s) failed`);
  process.exit(1);
}
console.log("seats ok");
