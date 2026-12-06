"use strict";
// Mocked-DOM test: render() against the real dxx-dedicated JSON shapes.
// Run: node web/render_test.js (no browser, no desktop interaction).
const fs = require("fs");
const path = require("path");
const assert = require("assert");

class Node_ {
  constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.className = ""; this.textContent = ""; this.classList = { add() {}, remove() {} }; this.tBodies = [this]; this.scrollTop = 0; this.clientHeight = 0; this.scrollHeight = 0; }
  append(...k) { for (const c of k) this.children.push(c); }
  replaceChildren(...k) { this.children = k; }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener() {}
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
global.fetch = async () => ({ ok: false, status: 401, json: async () => ({}) });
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
  rules: { game_name: "Arena", mode: "anarchy", data_mode: "shareware", max_players: 8, pps: 20, playtime_seconds: 0, kill_goal: 0, intermission_seconds: 10, vote_seconds: 20, vote_options_count: 3, exclude_recent_maps: 2, rtv_threshold: 0.5, early_lock_threshold: 0.6, allow_extend_current: true },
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
assert.strictEqual(els["scoreboard"].children.length, 2, "scoreboard rows");
assert.ok(els["events"].text().includes("ann killed bob"));
assert.ok(els["bans"].text().includes("1.2.3.4"));
console.log("render_test ok");
