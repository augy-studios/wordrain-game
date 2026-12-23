# Word Rain

Words fall like rain. Type each one before it reaches the water; every miss
raises the water, every word you pop lowers it, and the game ends when the
water reaches the top. Plays offline, with a physical keyboard or the
on-screen one on a phone, or races two to four players on the same words,
each on their own device, best on the same network.

Live at <https://wordrain.uwuapps.org>.

## What runs where

| Part | Runs on |
|---|---|
| `main-site/`, the PWA and the leaderboard API (`main-site/api/`) | Vercel, root directory `main-site` |
| Database, `wordrain_*` tables | The shared uwuapps Supabase project |
| Network races | Browser to browser over WebRTC. PeerJS's public broker introduces the devices, and the host's device plays every player's game. When a guest cannot reach the host directly, it retries through Cloudflare's TURN relay, with short-lived credentials from `main-site/api/turn.js` |
| Relay credentials | Cloudflare Realtime TURN, key `CF_TURN_KEY_ID` |

The game itself runs entirely in the browser and needs no server. The server
is only for the leaderboard: it starts a clock when a game begins, and checks
a finished game's numbers against it before adding them.

**Privacy.** PeerJS's broker sees every device's IP address while it pairs
them. When the relay is used, Cloudflare also sees both IP addresses and how
much traffic passes, never the typing or the words: the data channel is DTLS
encrypted end to end. A race's game is never on a server; only a finished
game that a player chooses to add to the leaderboard is sent, as in solo play.

## Layout

```
README.md
docs/            the specs this is built to
migrations/      SQL to run in the Supabase SQL editor
scripts/         pre-deploy checks and tests
main-site/       the site Vercel deploys, including api/
```

`docs/` holds the specs this is built to: `uwuapps-theme.md` and
`uwuapps-retrofit-time-mode.md` (the theme system with time-based mode),
`update-bar-spec.md` (the update prompt bar), `STUN-p2p-spec.md` (pairing for
network races), `CFTURN-p2p-spec.md`, the relay fallback on top of the STUN
one, and `liquid-glass-spec.md` (the glass over the game).
`main-site/README.md` covers the app itself.

## First setup

1. Run every file in `migrations/`, in order, in the Supabase SQL editor.
2. On the Vercel project, set `SUPABASE_URL` and `SUPABASE_SERVICE_KEY`, from
   the Supabase dashboard's Data API settings, and for the relay
   `CF_TURN_KEY_ID` and `CF_TURN_API_TOKEN` (a key made under **Realtime >
   TURN Server** in the Cloudflare dashboard; best as team-level shared
   variables linked to each project). See `main-site/.env.example`.
3. Add the relay's rate limit: in the Vercel project, **Firewall > Configure >
   New rule**. If Request Path equals `/api/turn`, then Rate Limit, keyed by
   IP, 30 requests per 60 seconds, action Deny (429). This is the relay's cost
   guard.
4. Put the word list at `main-site/wordlist.json`.
5. Deploy `main-site`.

Without the Cloudflare variables, `/api/turn` answers 503 and network races
stay STUN only: they work on the same wifi or over a hotspot, and often
between home connections, but not across every kind of network. Everything
else is unaffected.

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
- Kicks also use a hidden random per-browser id (`js/player-id.js`), so a reload does not get round them. The id is not the leaderboard key and never leaves the game connection: it goes only to the host in the guest's hello.
- Typing in the chat box never reaches the game, and closing chat gives focus
  back to the game's typing box.

The rules are `js/chat-core.js` (the same file in every uwugames game), the host's
checks `js/chat-host.js`, the panel `js/chat.js`; `scripts/test-chat.mjs` tests them.

## The relay: cost and emergency stop

Cloudflare bills relayed data sent to clients: the first 1,000 GB a month is
free, then $0.05 per GB. Only guests whose direct path failed use it. A race
sends each guest about 20 snapshots a second, which is about 80 MB per
relayed guest-hour, so the free allowance is roughly 12,000 relayed
guest-hours a month. Watch usage under **Realtime** in the Cloudflare
dashboard. To switch the relay off, fastest first:

1. Delete or regenerate the TURN key in the Cloudflare dashboard. Immediate.
   To turn it back on, make a new key, update `CF_TURN_KEY_ID` and
   `CF_TURN_API_TOKEN` in Vercel, and redeploy.
2. Set `TURN_DISABLED` to any value in Vercel and redeploy. Keeps the key.
   Remove it and redeploy to turn the relay back on.

Either way races fall back to STUN only. Credentials already handed out keep
working until their 4 hour TTL ends, unless the key is deleted.

## Before every deploy

1. Bump `VERSION` in `main-site/sw.js`. Without it, returning visitors keep
   the previous build and never see the update bar.
2. Run the checks:

```
node scripts/check-sw.mjs
node scripts/check-precache.mjs
node scripts/check-theme.mjs
node scripts/check-turn.mjs        # no TURN URL or credential in the site
node scripts/test-match.mjs        # /api/match input checks, stubbed queue
node scripts/test-race.mjs         # fields run headless, as the host runs them, make games the API accepts
```

## Leaderboard integrity

A browser game cannot prove its score. What the API does instead, in
`main-site/js/rules.js`, is refuse anything real play could not have made:

- a game longer than the time the server saw pass since its run started
- a game that did not end, with fewer misses than it takes to fill the water
- a level that does not match the game's length
- more words and misses than drops could have fallen in that time
- a score above what typing at 20 characters a second could earn

A network race's games go through the same checks. The host's device plays
every player's field, so the log it keeps for a guest is the one the guest
submits, from the guest's own run, which the guest started when the race did.
Each run can be submitted once, only from the browser that started it, and
only within three hours. This bounds cheating; it does not prevent it. A
cheat who scripts plausible numbers at a plausible pace gets through.
