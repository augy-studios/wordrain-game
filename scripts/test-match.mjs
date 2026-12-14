#!/usr/bin/env node
// api/match.js input checks, with Supabase stubbed out: sizes, codes, tickets,
// names and settings are validated and cleaned before the queue sees them, and
// a skill that cannot be worked out leaves the player unrated.
//
// Run: node scripts/test-match.mjs

process.env.SUPABASE_URL = "http://stub.invalid";
process.env.SUPABASE_SERVICE_KEY = "stub";

const calls = [];
let skillReply = { ok: true, body: "0.75" };
globalThis.fetch = async (url, init) => {
  const name = String(url).split("/rpc/")[1];
  const args = JSON.parse(init.body);
  calls.push({ name, args });
  if (name === "wordrain_match_skill") {
    return skillReply.ok
      ? new Response(skillReply.body, { status: 200 })
      : new Response("missing", { status: 404 });
  }
  return new Response(JSON.stringify({ status: "waiting", ticket: "t" }), { status: 200 });
};

const { default: handler } = await import("../main-site/api/match.js");

let failures = 0;
const check = (ok, what) => {
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

async function post(body) {
  calls.length = 0;
  const res = { code: 0, json: null, headers: {}, headersSent: false };
  res.setHeader = (k, v) => (res.headers[k] = v);
  res.status = (c) => ((res.code = c), res);
  res.json = (j) => ((res.body = j), (res.headersSent = true), res);
  await handler({ method: "POST", body }, res);
  return res;
}

const KEY = "abcdefghijklmnop1234";
const base = { client_key: KEY, size: 3, code: "abc234", name: " Ann <b> ", settings: { mode: "Word race", "bad key!": 1, n: 2, big: Infinity } };

let r = await post(base);
const poll = calls.find((c) => c.name === "uwugames_match_poll");
check(r.code === 200 && poll, "valid poll reaches the queue");
check(poll.args.p_app === "wordrain" && poll.args.p_size === 3, "app and size");
check(poll.args.p_code === "ABC234", "code upper-cased");
check(poll.args.p_name === "Ann b", `name cleaned (${poll.args.p_name})`);
check(JSON.stringify(poll.args.p_settings) === '{"mode":"Word race","n":2}', "settings cleaned");
check(poll.args.p_skill === 0.75, "skill from the server");

check((await post({ ...base, size: 5 })).code === 400, "size above 4 refused");
check((await post({ ...base, size: 1 })).code === 400, "size 1 refused");
check((await post({ ...base, code: "a!" })).code === 400, "bad code refused");
check((await post({ ...base, ticket: "nope" })).code === 400, "bad ticket refused");
check((await post({ ...base, client_key: "short" })).code === 400, "bad client key refused");
check((await post({ ...base, action: "wat" })).code === 400, "bad action refused");

skillReply = { ok: false };
await post(base);
check(calls.find((c) => c.name === "uwugames_match_poll").args.p_skill === null, "skill RPC failing leaves it unrated");

const ticket = "0b0d3a2e-1c4f-4a56-8d1e-0123456789ab";
r = await post({ ...base, ticket });
check(!calls.some((c) => c.name === "wordrain_match_skill"), "skill only asked on a new search");
r = await post({ client_key: KEY, action: "cancel", ticket });
check(r.body?.status === "cancelled" && calls[0].name === "uwugames_match_cancel", "cancel");

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
