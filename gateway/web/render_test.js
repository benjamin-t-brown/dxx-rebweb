"use strict";
// Mocked-DOM test: render() against the real dxx-dedicated JSON shapes.
// Run: node web/render_test.js (no browser, no desktop interaction).
const fs = require("fs");
const path = require("path");
const assert = require("assert");

class Node_ {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.className = ""; this.textContent = ""; this.classList = { add() {}, remove() {} }; this.tBodies = [this]; this.scrollTop = 0; this.clientHeight = 0; this.scrollHeight = 0; this.listeners = {}; this.value = ""; this.checked = false; }
  append(...k) { for (const c of k) this.children.push(c); }
  replaceChildren(...k) { this.children = k; }
  setAttribute(k, v) { this.attrs[k] = v; if (k === "id") els[v] = this; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  focus() {}
  text() { return this.textContent + this.children.map((c) => (typeof c === "string" ? c : c.text())).join(" "); }
}
const els = {};
global.window = { __ADMIN_TEST__: {} };
global.document = {
  getElementById: (id) => (els[id] = els[id] || new Node_("div")),
  createElement: (t) => new Node_(t),
  createTextNode: (t) => { const n = new Node_("#text"); n.textContent = t; return n; },
  querySelectorAll: () => [],
};
const requests = [];
global.fetch = async (url, opts) => {
  requests.push({ url, opts });
  if (url === "api/session") return { ok: false, status: 401, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => ({}) };
};
global.setInterval = () => 0;
global.setTimeout = () => 0;
global.clearTimeout = () => {};
global.clearInterval = () => {};

eval(fs.readFileSync(path.join(__dirname, "admin", "admin.js"), "utf8"));
const render = window.__ADMIN_TEST__.render;
assert.ok(render, "render hook missing");

render({
  online: true, server: "d2-1", name: "d2",
  status: { name: "Arena", game: "d2x", protocol: 17, mode: "anarchy", state: "playing", mission: "adak", title: "Adak", level: 1, players: 2, max_players: 8, udp_port: 42424, uptime_sec: 3725, queued_next: null },
  players: [
    { slot: 0, name: "ann", state: "playing", team: null, muted: false, admin: false, kills: 3, deaths: 1 },
    { slot: 1, name: "bob", state: "playing", team: null, muted: true, admin: false, kills: 5, deaths: 0 },
  ],
  rules: { game_name: "Arena", mode: "anarchy", data_mode: "shareware", max_players: 8, pps: 20, playtime_seconds: 0, kill_goal: 0, intermission_seconds: 10, vote_seconds: 20, vote_options_count: 3, exclude_recent_maps: 2, rtv_threshold: 0.5, early_lock_threshold: 0.6, allow_extend_current: true, visibility: "private", prune_disconnected_players: false, reconnect_grace_seconds: 45 },
  rotation: [{ slug: "adak", level: 1, index: 0, current: true }],
  bans: [{ ip: "1.2.3.4", created: 1, expires: 0, reason: "x" }],
  vote: { phase: "idle" },
  events: [{ seq: 1, time: 1700000000, type: "kill", message: "ann killed bob" }],
  errors: {},
});
const info = els["match-info"].text();
assert.ok(info.includes("1h 2m"), "uptime not rendered: " + info);
assert.ok(info.includes("Adak"), info);
const ro = els["rules-readonly"].text();
for (const s of ["anarchy", "20", "shareware"]) assert.ok(ro.includes(s), "readonly rules missing " + s + ": " + ro);
const rulesForm = els["rules-form"].text();
for (const s of ["Visibility", "Prune disconnected players", "Reconnect grace (s)"]) assert.ok(rulesForm.includes(s), "editable rule missing " + s + ": " + rulesForm);
assert.strictEqual(els["scoreboard"].children.length, 2, "scoreboard rows");
assert.ok(els["events"].text().includes("ann killed bob"));
assert.ok(els["bans"].text().includes("1.2.3.4"));

// ---- rules submission with the visibility select -----------------------
// Regression: the select was parsed with parseFloat(), so submitting any
// rule change sent visibility: null and the server rejected the whole patch.
(async () => {
  const form = els["rules-form"];
  const submit = form.listeners.submit && form.listeners.submit[0];
  assert.ok(submit, "rules form submit handler missing");
  // Simulate the user editing the new controls.
  els["rule-visibility"].value = "public";
  els["rule-prune_disconnected_players"].checked = true;
  els["rule-reconnect_grace_seconds"].value = "30";
  await submit({ preventDefault() {} });
  const req = requests.find((r) => r.opts && r.opts.method === "POST" && r.url.endsWith("/set_rules"));
  assert.ok(req, "set_rules request not sent");
  const patch = JSON.parse(req.opts.body).patch;
  assert.strictEqual(patch.visibility, "public", "visibility must be the select string");
  assert.strictEqual(patch.prune_disconnected_players, true);
  assert.strictEqual(patch.reconnect_grace_seconds, 30);
  console.log("render_test ok");
})().catch((e) => { console.error(e); process.exit(1); });
