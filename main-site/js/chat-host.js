// The host's side of live chat, without the DOM so scripts/test-chat.mjs can
// run it: what a message must pass before it is relayed, the per-sender rate
// limit, and who has been removed from this session.
//
// Chat goes peer to peer over the race's own connection, relayed by the host.
// It is never sent to or stored on a server. See README, "Live chat".

import { cleanChat, makeRateLimit } from "./chat-core.js";

// A raw message longer than this is not a person typing; it is dropped before
// any work is done on it. The real limit, CHAT_MAX, applies after.
const RAW_MAX = 1000;

export function makeChatHost() {
  const limit = makeRateLimit();
  const peers = new Set();
  const sids = new Set();
  return {
    // `id` is the sender's seat id. { ok: true, text } to relay, or
    // { ok: false, reason: "invalid" | "slow" }. Dropped messages do not use
    // up the sender's allowance; only relayed ones do.
    accept(id, raw, now = Date.now()) {
      if (typeof raw !== "string" || raw.length > RAW_MAX) return { ok: false, reason: "invalid" };
      const text = cleanChat(raw);
      if (text === null) return { ok: false, reason: "invalid" };
      if (!limit.allow(id, now)) return { ok: false, reason: "slow" };
      return { ok: true, text };
    },
    forget(id) {
      limit.forget(id);
    },
    // A removed guest is refused, by connection and by the stable id it
    // sends when it joins, for the rest of the session.
    ban(peer, sid) {
      if (peer) peers.add(peer);
      if (sid) sids.add(sid);
    },
    isBanned(peer, sid) {
      return peers.has(peer) || (Boolean(sid) && sids.has(sid));
    },
  };
}
