"use strict";
(function () {
  const $ = (id) => document.getElementById(id);
  let csrf = "";
  let serverId = "";
  let stream = null;
  let pollTimer = null;
  let rotation = [];
  let lastRules = {};
  let rulesDirty = false;
  let catalog = [];
  // data_mode reported by the selected server, so the Retail pack can offer
  // the right built-in campaign (descent / d2 / d2demo).
  let lastDataMode = "";

  // Supported live rules (mirrors dxx-dedicated's set_rules validator).
  const RULES = [
    { key: "game_name", label: "Game name", type: "text", max: 24, full: true },
    { key: "max_players", label: "Max players", type: "int", min: 1, max: 32 },
    { key: "playtime_seconds", label: "Playtime (s)", type: "int", min: 0, max: 1000000 },
    { key: "kill_goal", label: "Kill goal", type: "int", min: 0, max: 32767 },
    { key: "intermission_seconds", label: "Intermission (s)", type: "int", min: 1, max: 120 },
    { key: "vote_seconds", label: "Map vote (s)", type: "int", min: 0, max: 120 },
    { key: "vote_options_count", label: "Vote options", type: "int", min: 1, max: 8 },
    { key: "rtv_threshold", label: "RTV threshold", type: "float", min: 0.01, max: 1, step: 0.01 },
    { key: "early_lock_threshold", label: "Early lock threshold", type: "float", min: 0.01, max: 1, step: 0.01 },
    { key: "allow_extend_current", label: "Allow extend current map", type: "bool" },
    { key: "visibility", label: "Visibility", type: "select", options: ["public", "private"] },
    { key: "prune_disconnected_players", label: "Prune disconnected players", type: "bool" },
    { key: "reconnect_grace_seconds", label: "Reconnect grace (s)", type: "int", min: 0, max: 600 },
    { key: "allow_join_in_progress", label: "Allow join in progress", type: "bool" },
  ];

  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) {
      if (k === "class") e.className = v;
      else if (k === "text") e.textContent = v;
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v);
    }
    for (const k of kids) if (k != null) e.append(k);
    return e;
  }

  function toast(msg, bad) {
    const t = $("toast");
    t.textContent = msg;
    t.className = "toast" + (bad ? " bad" : "");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.add("hidden"), 4000);
  }

  async function api(path, opts) {
    opts = opts || {};
    const headers = { Accept: "application/json" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.method && opts.method !== "GET") headers["X-CSRF-Token"] = csrf;
    const res = await fetch("api/" + path, {
      method: opts.method || "GET",
      headers,
      credentials: "same-origin",
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch (e) { /* non-JSON error body */ }
    if (res.status === 401) { showLogin(); throw new Error("unauthorized"); }
    if (!res.ok) throw new Error((data && data.error) || res.statusText);
    return data;
  }

  async function act(name, body, okMsg) {
    try {
      await api("servers/" + encodeURIComponent(serverId) + "/" + name, { method: "POST", body: body || {} });
      toast(okMsg || name + ": ok");
      refresh();
      loadAudit();
      return true;
    } catch (e) {
      toast(name + ": " + e.message, true);
      return false;
    }
  }

  // ---- login / session ------------------------------------------------
  function showLogin() {
    closeStream();
    $("app").classList.add("hidden");
    $("login").classList.remove("hidden");
    $("login-pw").focus();
  }

  async function showApp() {
    $("login").classList.add("hidden");
    $("app").classList.remove("hidden");
    const s = await api("servers");
    const sel = $("server-select");
    sel.replaceChildren();
    for (const sv of s.servers) sel.append(el("option", { value: sv.id, text: sv.name || sv.id }));
    servers = s.servers || [];
    serverId = sel.value;
    try { catalog = (await api("maps")).missions || []; } catch (e) { catalog = []; }
    renderMaps();
    loadAudit();
    loadGatewayBans();
    loadReplays();
    connect();
  }

  $("login-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("login-err").textContent = "";
    try {
      const res = await fetch("api/login", {
        method: "POST", credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: $("login-pw").value }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { $("login-err").textContent = data.error || "login failed"; return; }
      csrf = data.csrf;
      $("login-pw").value = "";
      await showApp();
    } catch (e) { $("login-err").textContent = e.message; }
  });

  $("logout").addEventListener("click", async () => {
    try { await api("logout", { method: "POST", body: {} }); } catch (e) { /* already logged out */ }
    csrf = "";
    showLogin();
  });

  $("server-select").addEventListener("change", (ev) => { serverId = ev.target.value; rulesDirty = false; rotation = []; rotation._editing = false; renderPasswordStatus(); renderMaps(); connect(); });

  // ---- join password --------------------------------------------------
  // Only whether a password is set is ever shown; the value goes out once, in the POST body.
  let servers = [];

  function renderPasswordStatus() {
    const sv = servers.find((x) => x.id === serverId);
    const set = !!(sv && sv.password_required);
    $("pw-status").textContent = !sv ? "" : set ? "Password set: browser players must enter it to join." : "No password: anyone can join.";
    $("pw-clear").disabled = !set;
  }

  async function refreshServers() {
    try { servers = (await api("servers")).servers || []; renderPasswordStatus(); } catch (e) { /* retried on the next action */ }
  }

  $("pw-set-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const pw = $("pw-set").value;
    if (!pw) { toast("Enter a password to set, or use Clear.", true); return; }
    if (await act("password", { password: pw }, "join password set")) { $("pw-set").value = ""; refreshServers(); }
  });

  $("pw-clear").addEventListener("click", async () => {
    if (await act("password", { password: "" }, "join password cleared")) refreshServers();
  });

  // ---- live updates (SSE with polling fallback) -----------------------
  function closeStream() {
    if (stream) { stream.close(); stream = null; }
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function connect() {
    closeStream();
    if (!serverId) return;
    if (window.EventSource) {
      stream = new EventSource("api/servers/" + encodeURIComponent(serverId) + "/stream");
      stream.addEventListener("state", (ev) => { setConn(true); render(JSON.parse(ev.data)); });
      stream.onerror = () => {
        setConn(false);
        // EventSource retries by itself; verify the session is still valid.
        fetch("api/session", { credentials: "same-origin" }).then((r) => { if (r.status === 401) showLogin(); });
      };
    } else {
      pollTimer = setInterval(refresh, 3000);
      refresh();
    }
  }

  async function refresh() {
    try { render(await api("servers/" + encodeURIComponent(serverId) + "/state")); setConn(true); }
    catch (e) { setConn(false); }
  }

  function setConn(ok) {
    const c = $("conn");
    c.textContent = ok ? "live" : "reconnecting";
    c.className = "pill " + (ok ? "ok" : "bad");
  }

  // ---- rendering -------------------------------------------------------
  function fmtUptime(s) {
    s = Number(s) || 0;
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h + "h " + m + "m";
  }

  function render(st) {
    const s = st.status || {};
    const info = $("match-info");
    info.replaceChildren();
    const rows = [
      ["Server", s.name || st.name || st.server], ["Online", st.online ? "yes" : "NO — " + ((st.errors || {}).status || "unreachable")],
      ["Game", s.game], ["Mode", s.mode], ["State", s.state],
      ["Mission", s.title ? s.title + " (" + s.mission + ")" : s.mission], ["Level", s.level],
      ["Players", s.players != null ? s.players + " / " + s.max_players : undefined],
      ["Waiting for players", s.state === "starting" && s.expected_players > 0 ?
        s.held_players + " / " + s.expected_players : undefined],
      ["Uptime", s.uptime_sec != null ? fmtUptime(s.uptime_sec) : (s.uptime != null ? fmtUptime(s.uptime) : undefined)],
    ];
    for (const [k, v] of rows) if (v !== undefined && v !== "") { info.append(el("dt", { text: k }), el("dd", { text: String(v) })); }
    const vote = st.vote;
    $("vote-info").textContent = vote && Object.keys(vote).length ? "Vote: " + JSON.stringify(vote) : "";
    renderPlayers(Array.isArray(st.players) ? st.players : []);
    renderEvents(Array.isArray(st.events) ? st.events : (st.events && st.events.events) || []);
    renderBans((st.bans && st.bans.bans) || (Array.isArray(st.bans) ? st.bans : []));
    renderRules(st.rules || {});
    renderRotation(st.rotation);
  }

  function btn(label, fn, cls) { return el("button", { text: label, onclick: fn, class: cls || "" }); }

  function renderPlayers(players) {
    const tb = $("scoreboard").tBodies[0];
    tb.replaceChildren();
    const live = players.filter((p) => p.state !== "empty" && p.state !== "disconnected");
    live.sort((a, b) => (b.kills || 0) - (a.kills || 0));
    for (const p of live) {
      const who = String(p.slot);
      const actions = el("td", { class: "actions" },
        btn("Kick", () => { const r = prompt("Kick " + p.name + " — reason (optional)", ""); if (r !== null) act("kick", { slot_or_name: p.slot, reason: r }); }),
        btn("Ban", () => { const r = prompt("Ban " + p.name + " for 1 hour — reason (optional)", ""); if (r !== null) act("ban", { slot_or_ip: p.slot, duration_sec: 3600, reason: r }); }, "danger"),
        btn(p.muted ? "Unmute" : "Mute", () => act("mute", { slot_or_name: p.slot, muted: !p.muted })),
        p.team ? btn("→ " + (p.team === "red" ? "Blue" : "Red"), () => act("move_team", { slot_or_name: p.slot, team: p.team === "red" ? "blue" : "red" })) : null);
      tb.append(el("tr", null,
        el("td", { text: who }), el("td", { text: p.name || "" }),
        el("td", { text: p.team || "", class: p.team ? "team-" + p.team : "" }),
        el("td", { text: String(p.kills || 0) }), el("td", { text: String(p.deaths || 0) }),
        el("td", { text: (p.muted ? "muted " : "") + (p.state || "") }), actions));
    }
    if (!live.length) tb.append(el("tr", null, el("td", { colspan: "7", class: "muted", text: "No players connected" })));
  }

  function renderEvents(events) {
    const ul = $("events");
    const atBottom = ul.scrollTop + ul.clientHeight >= ul.scrollHeight - 8;
    ul.replaceChildren();
    for (const e of events) {
      const t = e.time ? new Date(typeof e.time === "number" ? e.time * 1000 : e.time).toLocaleTimeString() : "";
      ul.append(el("li", null, el("time", { text: t }), el("b", { text: (e.type || "") + " " }), document.createTextNode(e.message || "")));
    }
    if (atBottom) ul.scrollTop = ul.scrollHeight;
  }

  function renderBans(bans) {
    const ul = $("bans");
    ul.replaceChildren();
    for (const b of bans) {
      const exp = b.expires ? new Date(b.expires * 1000).toLocaleString() : "permanent";
      ul.append(el("li", null, el("span", { class: "grow", text: b.ip + " — " + exp + (b.reason ? " — " + b.reason : "") }),
        btn("Unban", () => act("unban", { ip: b.ip }))));
    }
    if (!bans.length) ul.append(el("li", { class: "muted", text: "No active bans" }));
  }

  function renderRules(rules) {
    lastRules = rules;
    const dataMode = String(rules.data_mode || "");
    if (dataMode && dataMode !== lastDataMode) {
      lastDataMode = dataMode;
      renderMaps();
    }
    renderRulesReadonly(rules);
    const form = $("rules-form");
    if (!form.dataset.built) {
      for (const r of RULES) {
        const input = el(r.type === "select" ? "select" : "input", { id: "rule-" + r.key, "data-key": r.key });
        if (r.type === "bool") input.type = "checkbox";
        else if (r.type === "text") { input.type = "text"; input.maxLength = r.max; }
        else if (r.type === "select") {
          for (const opt of r.options) input.append(el("option", { value: opt, text: opt }));
        }
        else { input.type = "number"; input.min = r.min; input.max = r.max; input.step = r.type === "int" ? 1 : r.step; }
        input.addEventListener("input", () => { rulesDirty = true; });
        input.addEventListener("change", () => { rulesDirty = true; });
        form.append(el("label", { class: r.full ? "full" : "" }, r.label, input));
      }
      form.append(el("div", { class: "row full" }, el("button", { type: "submit", text: "Apply rules" })));
      form.dataset.built = "1";
    }
    if (rulesDirty) return;
    for (const r of RULES) {
      const input = $("rule-" + r.key), v = rules[r.key];
      if (v === undefined) continue;
      if (r.type === "bool") input.checked = !!v; else input.value = v;
    }
  }

  // Rules the server reports but set_rules cannot change yet.
  const RULES_READONLY = [
    ["mode", "Game mode"], ["pps", "Packets per second"], ["data_mode", "Data"],
    ["exclude_recent_maps", "Exclude recent maps"],
    ["mouselook", "Mouselook"], ["friendly_fire", "Friendly fire"], ["allowed_items", "Allowed items"],
  ];

  function renderRulesReadonly(rules) {
    const dl = $("rules-readonly");
    dl.replaceChildren();
    for (const [k, label] of RULES_READONLY) {
      if (rules[k] === undefined) continue;
      const v = typeof rules[k] === "object" ? JSON.stringify(rules[k]) : String(rules[k]);
      dl.append(el("dt", { text: label }), el("dd", { text: v + " (read-only)" }));
    }
  }

  $("rules-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const patch = {};
    for (const r of RULES) {
      const input = $("rule-" + r.key);
      let v;
      if (r.type === "bool") v = input.checked;
      else if (r.type === "text" || r.type === "select") v = input.value;
      else if (input.value === "") continue;
      else v = r.type === "int" ? parseInt(input.value, 10) : parseFloat(input.value);
      if (lastRules[r.key] !== v) patch[r.key] = v;
    }
    if (!Object.keys(patch).length) { toast("No rule changes"); return; }
    if (await act("set_rules", { patch }, "Rules updated")) rulesDirty = false;
  });

  // ---- maps & rotation ------------------------------------------------
  const PACK_LABELS = {default: "Default", retail: "Retail", allmissions: "All Missions", ranger: "Ranger Missions"};

  function packLabel(pack) {
    if (PACK_LABELS[pack]) return PACK_LABELS[pack];
    const s = String(pack || "");
    return s ? s.charAt(0).toUpperCase() + s.slice(1) : "Other";
  }

  function packOptions() {
    const extra = [];
    for (const m of catalog) {
      const p = m.pack || "default";
      if (p !== "default" && p !== "retail" && !extra.includes(p)) extra.push(p);
    }
    extra.sort();
    return [["Default", "default"], ["Retail", "retail"], ["All", "all"]].concat(extra.map((p) => [packLabel(p), p]));
  }

  // The stock campaign is not a catalog file: the engine resolves it by name.
  // Include it under the Retail and All views so an admin can return a server
  // to retail levels as well as choosing a community pack.
  function builtinCatalogEntry() {
    const sv = servers.find((x) => x.id === serverId);
    const gm = /^d([12])/i.exec(String((sv && sv.game) || ""));
    if (!gm) return null;
    const game = "d" + gm[1], shareware = lastDataMode === "shareware";
    const slug = game === "d1" ? "descent" : (shareware ? "d2demo" : "d2");
    const levels = game === "d1" ? (shareware ? 7 : 27) : (shareware ? 3 : 24);
    return { slug, title: "Built-in Campaign", game, pack: "retail", level_count: levels };
  }

  function catalogWithBuiltin() {
    const builtin = builtinCatalogEntry();
    return builtin ? catalog.concat([builtin]) : catalog;
  }

  function filteredCatalog() {
    const pack = $("map-pack").value || "default";
    const q = $("map-search").value.trim().toLowerCase();
    const sv = servers.find((x) => x.id === serverId);
    const gm = /^d([12])/i.exec(String((sv && sv.game) || ""));
    const game = gm ? "d" + gm[1] : "";
    return catalogWithBuiltin().filter((m) => {
      if (game && m.game !== game) return false;
      // The built-in campaign belongs to Retail; keep it visible in Default
      // and All too, so it is always one click away.
      const builtin = m.pack === "retail" && /^(descent|d2|d2demo)$/.test(m.slug);
      if (!builtin && pack !== "all" && (m.pack || "default") !== pack) return false;
      if (!q) return true;
      return String(m.title || "").toLowerCase().includes(q) || String(m.slug || "").toLowerCase().includes(q);
    });
  }

  function renderMaps() {
    const packSel = $("map-pack");
    const keep = packSel.value;
    packSel.replaceChildren();
    for (const [label, value] of packOptions()) packSel.append(el("option", { value, text: label }));
    packSel.value = keep && Array.from(packSel.options).some((o) => o.value === keep) ? keep : "default";
    const sel = $("map-select");
    sel.replaceChildren();
    for (const m of filteredCatalog()) sel.append(el("option", { value: m.slug, text: m.title ? m.title + " (" + m.slug + ")" : m.slug }));
    renderLevels();
  }

  // Levels come from the chosen catalog mission, so the admin never guesses a
  // level the mission does not have.
  function renderLevels() {
    const slug = $("map-select").value;
    const m = catalogWithBuiltin().find((x) => x.slug === slug);
    const count = Math.max(1, (m && m.level_count) | 0);
    const sel = $("map-level");
    sel.replaceChildren();
    for (let i = 1; i <= count; i++) sel.append(el("option", { value: String(i), text: "Level " + i }));
    sel.value = "1";
  }

  $("map-pack").addEventListener("change", renderMaps);
  $("map-search").addEventListener("input", renderMaps);
  $("map-select").addEventListener("change", renderLevels);

  function mapBody() {
    return { slug: $("map-select").value, level: parseInt($("map-level").value, 10) || 1 };
  }

  $("map-switch").addEventListener("click", () => {
    const b = mapBody();
    const mode = $("map-mode").value;
    if (mode) b.mode = mode;
    if (b.slug && confirm("Switch to " + b.slug + " level " + b.level + " now?")) act("switch_map", b, "Switching map");
  });
  $("map-queue").addEventListener("click", () => { const b = mapBody(); if (b.slug) act("queue_next_map", b, "Queued next map"); });
  $("map-rot-add").addEventListener("click", () => { const b = mapBody(); if (b.slug) { rotation.push(b); drawRotation(); } });

  function renderRotation(rot) {
    if (rotation._editing) return;
    let list = Array.isArray(rot) ? rot : (rot && (rot.list || rot.rotation)) || [];
    rotation = list.map((e) => (typeof e === "string" ? { slug: e } : { slug: e.slug, level: e.level }));
    drawRotation();
  }

  function drawRotation() {
    const ol = $("rotation");
    ol.replaceChildren();
    rotation.forEach((e, i) => {
      const edit = () => { rotation._editing = true; };
      ol.append(el("li", null,
        el("span", { class: "grow", text: e.slug + (e.level ? " L" + e.level : "") }),
        btn("↑", () => { if (i > 0) { edit(); [rotation[i - 1], rotation[i]] = [rotation[i], rotation[i - 1]]; drawRotation(); } }),
        btn("↓", () => { if (i < rotation.length - 1) { edit(); [rotation[i + 1], rotation[i]] = [rotation[i], rotation[i + 1]]; drawRotation(); } }),
        btn("✕", () => { edit(); rotation.splice(i, 1); drawRotation(); })));
    });
  }

  // Mark the rotation as locally edited so live updates don't clobber it.
  $("map-rot-add").addEventListener("click", () => { rotation._editing = true; });

  $("rot-save").addEventListener("click", async () => {
    if (!rotation.length) { toast("Rotation needs at least one map", true); return; }
    const list = rotation.map((e) => (e.level ? { slug: e.slug, level: e.level } : { slug: e.slug }));
    if (await act("set_rotation", { list }, "Rotation saved")) rotation._editing = false;
  });

  // ---- bans / announcements / audit ----------------------------------
  $("ban-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const raw = $("ban-target").value.trim();
    const target = /^\d+$/.test(raw) ? parseInt(raw, 10) : raw;
    const body = { slot_or_ip: target, duration_sec: parseInt($("ban-dur").value, 10) || 0 };
    const reason = $("ban-reason").value.trim();
    if (reason) body.reason = reason;
    if (await act("ban", body, "Ban applied")) $("ban-target").value = "";
  });

  $("say-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (await act("say", { message: $("say-msg").value }, "Announcement sent")) $("say-msg").value = "";
  });

  for (const b of document.querySelectorAll("button[data-act]")) {
    b.addEventListener("click", () => { if (confirm(b.textContent + "?")) act(b.dataset.act, {}); });
  }

  async function loadAudit() {
    try {
      const data = await api("audit");
      const tb = $("audit").tBodies[0];
      tb.replaceChildren();
      for (const e of data.entries.slice(0, 50)) {
        tb.append(el("tr", null, el("td", { text: new Date(e.time).toLocaleTimeString() }), el("td", { text: e.actor }),
          el("td", { text: e.server || "" }), el("td", { text: e.action }), el("td", { text: e.result + (e.error ? ": " + e.error : "") })));
      }
    } catch (e) { /* shown elsewhere */ }
  }
  setInterval(() => { if (csrf) loadAudit(); }, 15000);

  // ---- gateway-wide bans ---------------------------------------------
  // Different from the per-server bans above: these apply to every game,
  // staging lobby, password exchange and room creation.
  function renderGatewayBans(list) {
    const ul = $("gateway-bans-list");
    ul.replaceChildren();
    for (const b of list) {
      const when = b.expires ? "until " + new Date(b.expires).toLocaleString() : "permanent";
      const what = [b.range, b.session ? "session " + b.session.slice(0, 8) + "…" : ""].filter(Boolean).join(" / ");
      ul.append(el("li", null,
        el("span", { class: "grow", text: what + " — " + when + (b.reason ? " — " + b.reason : "") + (b.public_only ? " (public only)" : "") }),
        btn("✕", async () => {
          try {
            await api("bans/" + encodeURIComponent(b.id), { method: "DELETE" });
            toast("Ban removed");
            loadGatewayBans();
            loadAudit();
          } catch (e) { toast("Unban: " + e.message, true); }
        })));
    }
    if (!list.length) ul.append(el("li", { class: "muted", text: "No gateway-wide bans" }));
  }

  async function loadGatewayBans() {
    const ul = $("gateway-bans-list");
    if (!ul) return;
    try {
      const data = await api("bans");
      renderGatewayBans(data.bans || []);
    } catch (e) {
      ul.replaceChildren(el("li", { class: "muted", text: e.message }));
    }
  }

  $("gban-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const range = $("gban-range").value.trim();
    const session = $("gban-session").value.trim();
    if (!range && !session) { toast("Enter an IP/CIDR or a browser session", true); return; }
    const body = { duration_sec: parseInt($("gban-dur").value, 10) || 0, public_only: $("gban-public").checked };
    if (range) body.range = range;
    if (session) body.session = session;
    const reason = $("gban-reason").value.trim();
    if (reason) body.reason = reason;
    try {
      await api("bans", { method: "POST", body });
      toast("Gateway ban applied");
      $("gban-range").value = "";
      $("gban-session").value = "";
      $("gban-reason").value = "";
      loadGatewayBans();
      loadAudit();
    } catch (e) { toast("Ban: " + e.message, true); }
  });
  setInterval(() => { if (csrf) loadGatewayBans(); }, 15000);

  // ---- match replays --------------------------------------------------
  function formatDuration(ms) {
    const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    const m = Math.floor(total / 60), s = total % 60;
    return m + ":" + String(s).padStart(2, "0");
  }

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n >= 1 << 30) return (n / (1 << 30)).toFixed(1) + " GiB";
    if (n >= 1 << 20) return (n / (1 << 20)).toFixed(1) + " MiB";
    if (n >= 1 << 10) return (n / (1 << 10)).toFixed(1) + " KiB";
    return n + " B";
  }

  function renderReplays(data) {
    const tb = $("replays").tBodies[0];
    tb.replaceChildren();
    const list = data.replays || [];
    $("replay-status").textContent = data.enabled === false
      ? "Replay recording is not configured on this gateway."
      : list.length + " of " + (data.total || list.length) + " recordings" + (data.dir ? " in " + data.dir : "");
    for (const r of list) {
      const players = (r.scoreboard || r.players || []).map((p) => p.callsign + " " + p.score).join(", ");
      tb.append(el("tr", null,
        el("td", { text: r.started_at ? new Date(r.started_at).toLocaleString() : "" }),
        el("td", { text: String(r.game || "").toUpperCase() }),
        el("td", { text: (r.mission_title || r.mission || "") + " / " + (r.level || 1) }),
        el("td", { text: r.mode || "" }),
        el("td", { text: players }),
        el("td", { text: formatDuration(r.duration_ms) }),
        el("td", { text: formatBytes(r.size) }),
        el("td", { class: "actions" }, btn("Delete", async () => {
          if (!confirm("Delete replay " + r.id + "?")) return;
          try {
            await api("replays/" + encodeURIComponent(r.id), { method: "DELETE" });
            toast("Replay deleted");
            loadReplays();
            loadAudit();
          } catch (e) { toast("Delete: " + e.message, true); }
        }, "danger"))));
    }
    if (!list.length) tb.append(el("tr", null, el("td", { colspan: 8, class: "muted", text: data.enabled === false ? "Replays are disabled." : "No recorded matches yet." })));
  }

  async function loadReplays() {
    try {
      renderReplays(await api("replays"));
    } catch (e) {
      $("replay-status").textContent = "Could not load replays: " + e.message;
    }
  }

  $("replay-prune").addEventListener("click", async () => {
    try {
      const res = await api("replays/prune", { method: "POST", body: {
        max_replays: parseInt($("replay-max").value, 10) || 0,
        max_replay_mb: parseInt($("replay-mb").value, 10) || 0,
      } });
      toast("Pruned " + (res.deleted || 0) + " replay(s)");
      loadReplays();
      loadAudit();
    } catch (e) { toast("Prune: " + e.message, true); }
  });

  if (window.__ADMIN_TEST__) window.__ADMIN_TEST__.render = render;

  // ---- boot -----------------------------------------------------------
  (async function boot() {
    try {
      const res = await fetch("api/session", { credentials: "same-origin" });
      if (res.ok) { csrf = (await res.json()).csrf; await showApp(); return; }
    } catch (e) { /* fall through to login */ }
    showLogin();
  })();
})();
