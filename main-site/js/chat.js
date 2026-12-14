// Live chat panel for network races: the screen only. The wire, the host's
// relay and the kick live in js/race.js and js/chat-host.js; the text rules in
// js/chat-core.js. Nothing here is sent or stored anywhere.
//
// Focus is the delicate part, because the game is typing driven: any letter
// that lands on the page (not in a field) is a letter in the game.
//
//   - Every key pressed inside the panel stops here (keydown never reaches
//     the game's window listener), and the game also ignores keys whose
//     target is an input.
//   - Opening the panel moves focus into its input; the typing box is left
//     alone, so no letter is typed into both.
//   - Closing the panel gives focus back to the game's typing box if that
//     is where it was, and otherwise lets go of it, never leaving it on a
//     hidden control. With a window open it goes to the chat button.
//   - The game never takes focus from the chat input (see js/game.js and
//     js/ui.js), and its on-screen keyboard is hidden while the panel is open.
//
// Everything from another device is drawn with textContent.

import { CHAT_KEEP, CHAT_MAX, QUICK_CHAT, chatEnabled, cleanChat, setChatEnabled } from "./chat-core.js";
import { hydrateIcons } from "./ui.js";

const $ = (id) => document.getElementById(id);
const COUNT_FROM = 100; // the counter shows from here
const CONFIRM_MS = 4000;

const st = {
  ready: false,
  active: false, // in a multiplayer session with someone to talk to
  open: false,
  unread: 0,
  players: [], // { uid, name, you, host, here, left }
  canKick: false,
  messages: [], // { kind, from, name, text, self }
  muted: new Set(), // this device only, this session only
  prev: null,
  pinnedAtOpen: null,
  stick: true,
};

let handlers = { send() {}, kick() {} };
let armed = null; // { uid, timer }: a Remove waiting for its second tap
let signature = "";

/* ---- the host's and guests' calls ---- */

export function initChat({ onSend, onKick }) {
  handlers = { send: onSend, kick: onKick };
  hydrateIcons($("chatBtn"));
  hydrateIcons($("chatPanel"));

  $("chatQuick").replaceChildren(
    ...QUICK_CHAT.map((text) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chat-chip";
      b.textContent = text;
      // Pressing a chip must not move focus out of the input.
      b.addEventListener("pointerdown", (e) => e.preventDefault());
      b.addEventListener("click", () => send(text));
      return b;
    })
  );

  const btn = $("chatBtn");
  let before = null;
  // Where focus was before the tap moved it, and kept where it is.
  btn.addEventListener("pointerdown", (e) => {
    before = document.activeElement;
    e.preventDefault();
  });
  btn.addEventListener("click", () => {
    const prev = before ?? document.activeElement;
    before = null;
    if (st.open) closeChat();
    else openChat(prev);
  });
  $("chatClose").addEventListener("click", () => closeChat());
  $("chatOffLink").addEventListener("click", () => setEnabled(false));

  const input = $("chatInput");
  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    if (send(input.value)) {
      input.value = "";
      updateCount();
    }
    input.focus({ preventScroll: true });
  });
  input.addEventListener("input", updateCount);

  // Nothing typed in here is the game's.
  $("chatPanel").addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      closeChat();
    }
  });
  $("chatLog").addEventListener("scroll", () => {
    const log = $("chatLog");
    st.stick = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  });

  const toggle = $("chatSetting");
  toggle?.addEventListener("click", () => setEnabled(!chatEnabled()));
  renderSetting();
  st.ready = true;
  sync();
}

// The session's state, from race.js. Safe to call very often: the screen is
// only touched when something it shows has changed.
export function setSession({ active, players = [], canKick = false }) {
  if (!st.ready) return;
  const sig = JSON.stringify([active, players, canKick]);
  if (sig === signature) return;
  signature = sig;
  st.active = Boolean(active);
  st.players = players;
  st.canKick = canKick;
  // A muted player who has gone is not remembered under their old name.
  sync();
  renderPlayers();
}

// A message to show: { from, name, text, self }. Dropped if chat is off here
// or the sender is muted. (The host relays regardless; this is the screen.)
export function receive({ from, name, text, self = false }) {
  if (!st.ready || !chatEnabled() || !st.active) return;
  if (typeof text !== "string" || !text) return;
  if (!self && st.muted.has(from)) return;
  push({ kind: "msg", from, name, text, self });
  if (!st.open && !self) {
    st.unread += 1;
    renderBadge();
  }
}

// A line from the app itself: "Slow down a little.", "Bob was removed".
export function notice(text) {
  if (!st.ready || !st.active) return;
  push({ kind: "sys", text });
}

// The session is over: nothing is kept.
export function clearChat() {
  if (!st.ready) return;
  st.messages = [];
  st.muted.clear();
  st.unread = 0;
  st.players = [];
  st.canKick = false;
  st.active = false;
  signature = "";
  armed && clearTimeout(armed.timer);
  armed = null;
  sync();
  renderLog();
  renderPlayers();
  renderBadge();
}

// A Remove button for the host's player lists: the first tap asks
// ("Remove Bob?"), the second removes.
export function kickButton(uid, name) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "chat-kick";
  b.dataset.kick = uid;
  b.dataset.name = name;
  paintKick(b);
  b.addEventListener("click", () => {
    if (armed?.uid === uid) {
      clearTimeout(armed.timer);
      armed = null;
      paintAllKicks();
      handlers.kick(uid);
      return;
    }
    if (armed) clearTimeout(armed.timer);
    armed = {
      uid,
      timer: setTimeout(() => {
        armed = null;
        paintAllKicks();
      }, CONFIRM_MS),
    };
    paintAllKicks();
  });
  return b;
}

function paintKick(b) {
  const asking = armed?.uid === b.dataset.kick;
  b.textContent = asking ? `Remove ${b.dataset.name}?` : "Remove";
  b.setAttribute("aria-label", asking ? `Remove ${b.dataset.name}? Tap again to confirm` : `Remove ${b.dataset.name}`);
  b.classList.toggle("asking", asking);
}

function paintAllKicks() {
  document.querySelectorAll("[data-kick]").forEach(paintKick);
}

/* ---- the screen ---- */

function setEnabled(on) {
  setChatEnabled(on);
  renderSetting();
  sync();
}

function renderSetting() {
  const toggle = $("chatSetting");
  if (!toggle) return;
  const on = chatEnabled();
  toggle.setAttribute("aria-checked", String(on));
  toggle.querySelector(".switch-state").textContent = on ? "On" : "Off";
}

// Whether the button and panel show at all.
function sync() {
  const show = st.active && chatEnabled();
  $("chatBtn").hidden = !show;
  if (!show && st.open) closeChat();
  renderBadge();
}

function openChat(prev) {
  if (!st.active || !chatEnabled()) return;
  if (st.open) {
    $("chatInput").focus({ preventScroll: true });
    return;
  }
  st.prev = prev ?? null;
  st.open = true;
  st.unread = 0;
  st.stick = true;
  $("chatPanel").hidden = false;
  $("chatBtn").setAttribute("aria-expanded", "true");
  document.body.classList.add("chat-open");
  renderBadge();
  renderLog();
  renderPlayers();
  $("chatInput").focus({ preventScroll: true });
}

function closeChat() {
  if (!st.open) return;
  st.open = false;
  const prev = st.prev;
  st.prev = null;
  $("chatPanel").hidden = true;
  $("chatBtn").setAttribute("aria-expanded", "false");
  document.body.classList.remove("chat-open");
  const here = document.activeElement;
  if (here && $("chatPanel").contains(here)) here.blur();

  const typingBox = document.getElementById("buffer");
  if (document.body.classList.contains("modal-open")) {
    // A window is open (the lobby): back to the button, not under the window.
    if (!$("chatBtn").hidden) $("chatBtn").focus({ preventScroll: true });
  } else if (prev && prev === typingBox && typingBox.isConnected) {
    typingBox.focus({ preventScroll: true });
  }
  // Otherwise nothing holds focus, so the game's keys work as before.
}

function send(raw) {
  if (!st.active || !chatEnabled()) return false;
  const text = cleanChat(raw);
  if (text === null) return false;
  handlers.send(text);
  return true;
}

function updateCount() {
  const n = [...$("chatInput").value].length;
  const el = $("chatCount");
  el.hidden = n < COUNT_FROM;
  el.textContent = `${n}/${CHAT_MAX}`;
  el.classList.toggle("full", n >= CHAT_MAX);
}

function renderBadge() {
  const badge = $("chatBadge");
  const n = st.unread;
  badge.hidden = n === 0;
  badge.textContent = n > 9 ? "9+" : String(n);
  $("chatBtn").setAttribute("aria-label", n ? `Open chat, ${n} unread` : st.open ? "Close chat" : "Open chat");
}

function push(line) {
  st.messages.push(line);
  while (st.messages.length > CHAT_KEEP) st.messages.shift();
  if (st.open) renderLog();
}

function renderLog() {
  const log = $("chatLog");
  log.replaceChildren(
    ...st.messages
      .filter((m) => m.kind === "sys" || m.self || !st.muted.has(m.from))
      .map((m) => {
        const li = document.createElement("li");
        if (m.kind === "sys") {
          li.className = "chat-sys";
          li.textContent = m.text;
          return li;
        }
        li.className = m.self ? "chat-line mine" : "chat-line";
        const who = document.createElement("strong");
        who.textContent = `${m.name}: `;
        const text = document.createElement("span");
        text.textContent = m.text;
        li.append(who, text);
        return li;
      })
  );
  if (st.stick) log.scrollTop = log.scrollHeight;
}

function renderPlayers() {
  const list = $("chatPlayers");
  const others = st.players.filter((p) => !p.you && p.uid && p.here && !p.left);
  list.hidden = others.length === 0;
  list.replaceChildren(
    ...others.map((p) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "chat-who";
      name.textContent = p.name;
      const mute = document.createElement("button");
      mute.type = "button";
      mute.className = "chat-mute";
      const muted = st.muted.has(p.uid);
      mute.textContent = muted ? "Unmute" : "Mute";
      mute.setAttribute("aria-pressed", String(muted));
      mute.setAttribute("aria-label", `${muted ? "Unmute" : "Mute"} ${p.name}`);
      mute.addEventListener("click", () => {
        if (st.muted.has(p.uid)) st.muted.delete(p.uid);
        else st.muted.add(p.uid);
        renderPlayers();
        renderLog();
      });
      li.append(name, mute);
      if (st.canKick && !p.host) li.append(kickButton(p.uid, p.name));
      return li;
    })
  );
}

export const chatOpen = () => st.open;
