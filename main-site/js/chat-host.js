// The host's side of live chat, without the DOM so scripts/test-chat.mjs can
// run it: what a message must pass before it is relayed, the per-sender rate
// limit, and who has been removed from this session.
//
// Chat goes peer to peer over the race's own connection, relayed by the host.
// It is never sent to or stored on a server. See README, "Live chat".

import { cleanChat, makeRateLimit } from "./chat-core.js";
import { validPlayerId } from "./player-id.js";

// A raw message longer than this is not a person typing; it is dropped before
// any work is done on it. The real limit, CHAT_MAX, applies after.
const RAW_MAX = 1000;

export const BANNED_PIDS_KEY = "wordrain.bannedPids";
export const PID_CAP = 50;

export function makeChatHost() {
  const limit = makeRateLimit();
  const peers = new Set();
  const sids = new Set();
  const pids = new Set();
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
    // A removed guest is refused, by connection, by the stable id it sends
    // when it joins and by the hidden player id in its hello (the one a
    // reload does not change), for the rest of the session. Only the host
    // ever holds the player id; it is never relayed or shown.
    ban(peer, sid, pid) {
      if (peer) peers.add(peer);
      if (sid) sids.add(sid);
      const ok = validPlayerId(pid);
      if (ok) {
        pids.delete(ok);
        pids.add(ok);
        while (pids.size > PID_CAP) pids.delete(pids.values().next().value);
      }
    },
    isBanned(peer, sid, pid) {
      return peers.has(peer) || (Boolean(sid) && sids.has(sid)) || (Boolean(validPlayerId(pid)) && pids.has(pid));
    },
    pids: () => [...pids],
  };
}

// The banned player ids for the code being hosted, in sessionStorage, so a
// host that reloads and reopens the same code keeps them. `storage` has get,
// set and remove. Another code starts clean.
export function saveBannedPids(storage, code, chatHost) {
  storage.set(BANNED_PIDS_KEY, JSON.stringify(chatHost.pids().slice(-PID_CAP)));
  storage.set(BANNED_PIDS_KEY + "Code", String(code));
}

export function restoreBannedPids(storage, code, chatHost) {
  if (storage.get(BANNED_PIDS_KEY + "Code") !== String(code)) return;
  try {
    const list = JSON.parse(storage.get(BANNED_PIDS_KEY));
    if (Array.isArray(list)) for (const pid of list.slice(-PID_CAP)) chatHost.ban("", "", pid);
  } catch {
    // Unreadable: nothing restored.
  }
}

export function clearBannedPids(storage) {
  storage.remove(BANNED_PIDS_KEY);
  storage.remove(BANNED_PIDS_KEY + "Code");
}
