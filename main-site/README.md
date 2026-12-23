# main-site

What Vercel deploys, served at <https://wordrain.uwuapps.org>. No build step:
these files are served as they are, and `api/` holds the serverless
functions.

| Path | What it is |
|---|---|
| `index.html` | The game page. Its `<head>` is the template every other page copies. |
| `404.html`, `404.css` | Not-found page, still on the template's own styles. |
| `sw.js` | Service worker: offline shell, and the update bar's waiting worker. |
| `manifest.json` | PWA manifest. |
| `wordlist.json` | The words, bucketed by length: `{ "4": [...], "5": [...] }`. A flat `{ "words": [...] }` works too. |
| `api/` | The leaderboard API and the relay credentials, below. Vercel does not route `api/_lib/`. |
| `css/` | `theme.css` is the uwuapps theme system verbatim; `style.css` is this app's layout; `liquid-glass.css` is the liquid glass, unchanged from the spec. |
| `js/` | ES modules. `app.js` is the entry point; every file must be in `PRECACHE` in `sw.js`. `rules.js` is also imported by `api/`, so keep it free of anything browser only. `sim.js` is one field of the game with no DOM, which `game.js` draws and the host of a network race runs for every guest. `net.js`, `race.js` and `qr.js` are the network races, below. |
| `fonts/` | Jua, and Nova Round for the drop words, self-hosted, with their licences. |
| `images/` | Manifest screenshots. |

**The game screen:** the game starts as soon as the page opens. Words fall on
teardrops; typing the start of one rings it, and finishing it pops it. Level,
misses and score float top left. The pause button floats top right, and under
it a tray of leaderboard, settings and theme buttons that slides off the edge
behind an arrow tab. The typing box floats at the bottom, with a button to
clear it. On phones and tablets an on-screen keyboard takes the bottom of the
screen, the typing box moves into its head, and drops stop at its top edge.

**The device's keyboard:** the typing box is a real text field, so tapping it
on a phone opens the phone's own keyboard. While that is open the game's keys
hide, the typing box rides just above it, and drops stop at its top edge,
found through the visual viewport. Anything the phone's keyboard types
counts, swiped words and suggestions included. Closing it brings the game's
keys back.

**Keys:** `Space` pause and resume, and play again once a game is over
(after a moment, so a late pause does not throw away the score). `F1`
restart, `Backspace` edit, `Esc` clear. In a network race `Space`, `F1` and `F2` do
nothing. Letters that match no falling word are ignored, and the typing box
shakes.

## Liquid glass

The pause button, tray, typing box, on-screen keyboard and replay bar are
liquid glass over the game's canvas, to `docs/liquid-glass-spec.md` at the
repo root; `game.js` paints the page's colour into the canvas so there is a
picture to bend. The panels, windows, chat and update bar lie over other parts
of the page, so they bend the page itself in Chromium and are frosted
elsewhere. `js/liquid-glass.js`, `js/glass-page.js`, `js/glass-blobs.js` and `css/liquid-glass.css`
are copied from the spec unchanged; `js/glass.js` says what is glass here.
Graphics Low in Settings brings back the plain frosted glass.

**Words:** `js/words.js` picks each one. Lengths start at 4 to 6 letters and
widen to 5 to 9 over four minutes, with a short one now and then. A long
word, 10 letters or more, comes now and then, never two at once: about one
every 15 to 20 seconds. Early long words stop at 11 letters; the longest open
up as the game goes. Each length is dealt from a shuffled deck, so its words
all come up once before any repeats, and the last 300 words dealt are held
back across lengths. Words already falling are skipped, and a word whose
first letter nothing on screen shares is preferred.

**The game loop:** `js/sim.js` is a `Field`: its drops, typing, water and
log, with no DOM. Everything it needs from the page goes out through hooks,
and it takes its size from `play` and `width`. `js/game.js` draws one and
feeds it keys; `js/race.js` runs more. Each drop's word, double and
position come from the game's seed and the drop's place in the game, so a
seed deals the same rain to every field. `scripts/test-race.mjs` plays fields headless and checks the games with `checkResult`.

**Game over:** the finished game can be added to the leaderboard under a
name, which is remembered in this browser. Four boards: best score, total
points, highest level, and most words in one game.

**Instant replay:** Watch replay on the game over panel plays the game back
over the field, drawn from a recording `js/replay.js` keeps while it is
played. A line above the timeline says what just happened: each letter typed,
each word popped or missed, each level, with mistakes in red, and the
timeline has a red tick at every miss. `Space` plays and pauses, `←` `→` step
back and forward one of those events at a time, dragging the timeline seeks,
and `Esc` or Done goes back to the game over panel. It plays at 0.5×, 1×, 2×
or 4×, as the sudoku game's replay does; the speed picked last is remembered
in this browser.

**Settings**, kept in this browser's local storage:

| Setting | Default | What it does |
|---|---|---|
| Leaderboard name | not set | Checked by `/api/leaderboard/name`; also saved by every successful submit. |
| Add finished games automatically | off | Submits every finished game under the saved name. Needs a name; clearing it turns this off. |
| Ignore letters that match no word | on | Off, a wrong letter stays in the typing box until `Backspace` or `Esc`, as in the old game. |
| Splash effects | on | The splashes when a word pops or lands. Always off with reduced motion. |
| On-screen keyboard | auto | Auto shows it on phones and tablets; Always and Never override that. |

**Offline:** the page, its scripts, the word list and the font are precached,
so the game plays with no connection. The leaderboard needs the network, and
nothing under `/api/` is ever cached. A game that started offline cannot be
added, since its run never started. A game that started online and finished
offline keeps its Add button, and can be added once the connection is back.

**Updates:** a new service worker installs and waits. The update bar at the
top of the page offers Reload or Not now, and nothing reloads until the
player asks. See `docs/update-bar-spec.md`.

Bump `VERSION` in `sw.js` on every change to anything in this directory.

## Network races

Per `docs/STUN-p2p-spec.md` and `docs/CFTURN-p2p-spec.md`. The people button
in the tray opens the panel: **Host a race** shows a code, a link
(`/join?id=CODE`, which `vercel.json` and the service worker both serve as the
game page) and a QR code, and lists who has joined; **Join** takes a code,
filled in from `?id=` or the last one used. Two to four devices: the host and
up to three guests. PeerJS loads from cdnjs only when somebody hosts or joins,
and is never cached. Leaving a network game, or the host stopping, returns to
solo play.

**The race.** The host starts it from the lobby. Everyone plays their own
field of the same seeded rain, which is the solo game, and sees the others'
score, level and misses in a strip under the level. A player is out when their
game ends, as in solo. When all are out the game over panel shows the
standings, the highest score wins, and the host can start another race on a
new seed. There is no pausing: Space, F1, the pause button and leaving the tab
do nothing to a race, and opening a window does not stop the rain. A guest who
drops is not waited for: their field keeps falling on the host and ends the way
any unplayed game does, and they can come back to it with the same code.

**The host runs every field.** Its device plays its own game in `game.js` and
one more `sim.js` field for each guest, all stepped together from one clock, so
the same code makes every game and none runs ahead. A guest sends what it
types (a key, backspace, clear, or the typing box as the device's keyboard
left it) and its field's size and input method. The host applies it and sends
that guest a full snapshot on every change and 20 times a second: its own
drops, typing, score, level, misses and water, and everyone's standings. A
snapshot carries the host's time. The guest carries each drop on from it at
its own pace and eases the water, so falling stays smooth through a stall of
50 to 200 ms, and shows a pop only when a snapshot says so. The guest echoes
its own keys in the typing box at once, laid over what the host last
reported, and the host's answer replaces them. A guest hearing nothing for 2
seconds says the connection looks stale; the host drops a guest it has not
heard from in 5. The on-screen keyboard and the device's keyboard work as in
solo.

**Messages.** Beyond the spec's `hello`, `state`, `bye` and `full`: `view`
(the field's size, touch or keyboard, and whether wrong letters are ignored),
`input`, `ping` and `result` (host to guest, with that guest's numbers and log
when its game ends), `old` and `closed`. Every message is checked on arrival:
types are an allowlist, numbers are clamped, text is cut to length, words are
a to z only, and nothing received is ever put into `innerHTML`. A name comes
from the guest's leaderboard name, is reduced to letters, digits, spaces,
hyphens and underscores, and is shown as text.

**Seats.** A guest passes a stable id kept in this browser in the metadata
of its connection, and the host keys seats by it, so a reload or a dropped
link takes the same seat back, mid-race too. Past four players, or once a race
has started, a new guest is told `full` and the connection is closed.

**Leaderboard.** Every player's game can be added as a solo game is, under
the same checks. Each player's page calls `/api/run/start` when the race
starts (a guest on the host's first snapshot of it), so the server's clock
starts then. The host keeps each field's log in the format `checkResult`
replays, with times in game time from the race's start, and sends a guest its
own with its numbers the moment that guest's game ends; the guest submits it
under its own run, with the same Add button and automatic setting. `rules.js`
did not change: a guest's game starts a moment after the host's field, by the
time its start message and `run/start` take, which `checkResult` only ever
counts in the player's favour, well inside its 15 second allowance, and the
log's times are the host's, which are never earlier than the player could have
reacted. A guest whose `run/start` failed, or whose page reloaded part way,
plays an unranked game. The seed is not part of what is verified.

**Direct first, relay second.** A guest first tries for 15 seconds with STUN
only, which works on the same wifi or a hotspot. If that cannot reach the
host, it fetches TURN credentials from `/api/turn` and tries once more, for
20 seconds, with Cloudflare's relay added. The screen says "Trying another
route." meanwhile, and never shows the failure in between. After 5 seconds of
a slow direct attempt the credentials are fetched ahead. A code that needed
the relay is remembered for the tab (sessionStorage), so a reconnect goes
straight to it. If the credentials cannot be had (403, 429, 503, offline),
the guest shows the same "could not reach" message as without the relay. A
wrong code or a broker error never touches the relay. The host is unchanged
and stays STUN only; a relayed guest shows "via relay" once connected.

The relay carries DTLS encrypted packets: Cloudflare sees both IP addresses
and how much passes, never the typing or the words. Credentials live only in
memory, never in storage. No TURN URL is in the site's files;
`scripts/check-turn.mjs` fails if one appears. To test the relay on purpose,
open the console on the guest and run
`(await import("/js/race.js")).join("CODE", { forceRelay: true })`, then
check the selected pair in `chrome://webrtc-internals` or `about:webrtc`: it
should have a `relay` candidate.

**Relay cost.** About 80 MB per relayed guest-hour at 20 snapshots a second,
billed by Cloudflare past 1,000 GB a month. See the root README for the
rate limit rule and the emergency stop.

**Keeping the host awake.** A host's own tab and the guests' fields keep
running when the tab is hidden, since the tick is a worker's, which the browser
does not throttle; the screen wake lock keeps the screen on while hosting or
joined. A host that locks its phone still stops: keep the host's screen on.

## Live chat

Network races have a chat: free text up to 140 characters plus one-tap
reactions, in the lobby and during play (the speech bubble at the left edge).
It is peer to peer only. A guest sends its line to the host, which cleans it,
rate limits it (3 messages per 5 seconds per player) and sends it to everyone;
nothing goes to or is kept on any server, and it is gone when the game ends.
Text is run through the GFTV word filter (the lists of links.gftv.asia) and
links become `[link]`. Every line is drawn as text, never as markup.

- **Mute** a player in the chat panel: hidden on this device, for this session.
- **Chat off** in Settings, or "Turn chat off" in the panel: no button, nothing
  sent, incoming chat dropped. A host with chat off still passes the others' lines on.
- **Remove**: the host can remove a guest (tap, then tap "Remove Bob?"). They
  are told, lose their seat (in a race their field ends, as when a guest
  leaves) and are refused by connection and by their stored player id for the
  rest of that hosting session.
- Typing in the chat box never reaches the game, and closing chat gives focus
  back to the game's typing box.

The rules are `js/chat-core.js` (the same file in every uwugames game), the host's
checks `js/chat-host.js`, the panel `js/chat.js`; `scripts/test-chat.mjs` tests them.

## Online matches

**Find a match** in the network race panel pairs strangers. The player picks a
size (2 to 4) and searches; `js/matchmaking.js` polls `POST /api/match` about
every two seconds, and only players who chose the same size are matched. Skill
comes first: the window is +/-0.1 of a 0 to 1 percentile and widens until,
after 30 seconds, anyone matches. The longest-waiting player hosts, under the
code the server hands out (their own saved host code is untouched), and their
options apply and are shown to the others. Guests join that code, retrying
`peer-unavailable` for up to 20 seconds. The host starts the race when the
match is full, or after 30 seconds with two or more; alone, it offers
"Search again". Pairing, the relay fallback and leaderboard submission are the
ordinary race paths, so online games are ranked like any race.

If a player reloads the page during an online match, it reopens as an ordinary
party (`js/resume.js`, kept in that tab's sessionStorage for 15 minutes): the
host hosts the same code again and shows "Reopened your online match", the
guests rejoin it, and the host starts the race by hand. Nobody is searched for
again. Leaving, being removed or the host stopping forgets the match.

Skill is worked out on the server, once per search, from the browser's own
submitted games: `wordrain_match_skill` (`migrations/003_wordrain_match_skill.sql`)
takes the best score among runs started with that client key and returns its
percentile among every name's best score. No submitted game means unrated,
treated as 0.5; so does the function not being applied yet.

Migrations, in order: `migrations/002_uwugames_matchmaking.sql` (the queue,
shared by every uwugames app, safe to run again) and
`migrations/003_wordrain_match_skill.sql`.

Manual step in Vercel: add a Firewall rule for `/api/match`, keyed by IP, 120
requests per 60 seconds, action Deny.

## Leaderboard API

All JSON. `client_key` is a random id the browser keeps in local storage; a
run can only be submitted with the key that started it.

| Endpoint | Body | Returns |
|---|---|---|
| `POST /api/run/start` | `client_key` | `run_id, expires_in` |
| `POST /api/leaderboard/submit` | `run_id, client_key, name, score, level, words, misses, duration_ms, log` | the name's best, total, level and words, and its rank on each board |
| `POST /api/leaderboard/name` | `name` | `name`, cleaned, or a `400` saying why not |
| `POST /api/turn` | `{}` | `iceServers, ttl`: Cloudflare TURN credentials for 4 hours, for network races |
| `GET /api/leaderboard` | `?board=best` (default), `total`, `level` or `words` | `board, entries`, cached 30 s |

Errors are `{ "error": code, "message"? }`: `400` bad input, `404` no such
run for this browser, `409` already submitted, `410` run older than three
hours, `422` a game real play could not have made. The numbers come from the
page, so they come with `log`, every drop popped or landed as
`[spawned ms, gone ms, word, hit, double]`, and submit replays it with
`checkResult` in `js/rules.js` against the run's server-side start time. The
numbers must be what the log adds up to, every word must be in the list and
no longer than the game could have dealt by then, the water must fill only
at the end, typing may not outrun 20 characters a second for long, words may
not be popped quicker than anyone could react more than now and then, and
doubles and long words may not beat the odds. The reason a game was refused goes to the logs,
not the caller. There is no login and there are no rate limits, except the
relay's, below.

`/api/turn` answers only pages on this same site, plus any origin listed in
`TURN_ALLOWED_ORIGINS`, and `403` to anything else. It answers `503` when
switched off or not configured, and `502` when Cloudflare fails. It does not
need Supabase. Its rate limit, 30 an address per minute, is a Vercel Firewall
rule, set in the dashboard rather than in code: see the root README.

## Environment variables (Vercel)

Documented in `.env.example`. `.vercelignore` keeps every env file out of
deployments, since anything in this directory would otherwise be served.

| Variable | Used for |
|---|---|
| `SUPABASE_URL` | The shared uwuapps project. |
| `SUPABASE_SERVICE_KEY` | Service role key. Server side only, never sent to a browser. |
| `CF_TURN_KEY_ID` | Cloudflare TURN key ID. Without it, network races stay STUN only. |
| `CF_TURN_API_TOKEN` | That key's API token. Server side only, never sent to a browser. |
| `TURN_ALLOWED_ORIGINS` | Optional. Extra origins allowed to use `/api/turn`, comma separated. |
| `TURN_DISABLED` | Optional. Any value switches the relay off, after a redeploy. |
