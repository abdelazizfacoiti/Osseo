/*
 * The control panel page: one self-contained document (no external files, no build step). The script builds every
 * element with textContent, never innerHTML, so nothing an agent wrote (a window title, a summary) can become markup.
 * The page title is fixed: agents' desktop actions refuse a window with this title (isOsseoControlWindowTitle).
 */

const STYLE = `
:root{--bg:#f6f7f9;--card:#fff;--ink:#1d2330;--mute:#667085;--line:#e4e7ec;--blue:#2563eb;--blue-soft:#e8efff;--green:#15803d;--green-soft:#e7f6ec;--amber:#b45309;--amber-soft:#fff4e0;--red:#c62828;--red-soft:#fdecec;--radius:14px;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#0f1218;--card:#171b23;--ink:#e6e9ef;--mute:#98a2b3;--line:#262c38;--blue:#6b9bff;--blue-soft:#1b2640;--green:#4ade80;--green-soft:#15281d;--amber:#fbbf24;--amber-soft:#2d2412;--red:#f87171;--red-soft:#2f1717}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 system-ui,-apple-system,"Segoe UI",Ubuntu,sans-serif}
header{position:sticky;top:0;z-index:5;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
.bar{max-width:1080px;margin:0 auto;padding:14px 20px;display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.brand{font-weight:700;font-size:17px;letter-spacing:.2px}
.brand small{font-weight:500;color:var(--mute);margin-left:6px;font-size:12px}
.spacer{flex:1}
main{max-width:1080px;margin:0 auto;padding:18px 20px 60px;display:grid;gap:16px}
nav{display:flex;gap:4px;flex-wrap:wrap}
nav a{color:var(--mute);text-decoration:none;padding:6px 10px;border-radius:8px;font-weight:550}
nav a:hover{background:var(--card);color:var(--ink)}
section{scroll-margin-top:74px;background:var(--card);border:1px solid var(--line);border-radius:var(--radius);padding:16px 18px}
section h2{margin:0 0 12px;font-size:15px;display:flex;align-items:center;gap:8px}
section h2 .count{font-size:12px;color:var(--mute);font-weight:500}
.chip{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:650;background:var(--green-soft);color:var(--green)}
.chip.dot::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
.chip.amber{background:var(--amber-soft);color:var(--amber)} .chip.red{background:var(--red-soft);color:var(--red)} .chip.blue{background:var(--blue-soft);color:var(--blue)} .chip.gray{background:var(--bg);color:var(--mute)}
button{font:inherit;font-weight:600;border:1px solid var(--line);background:var(--card);color:var(--ink);padding:6px 12px;border-radius:9px;cursor:pointer;transition:background .12s,border-color .12s}
button:hover{border-color:var(--mute)} button:disabled{opacity:.5;cursor:default}
button.primary{background:var(--blue);border-color:var(--blue);color:#fff} button.danger{color:var(--red)} button.danger.solid{background:var(--red);border-color:var(--red);color:#fff}
button.small{padding:3px 9px;font-size:12.5px}
.row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.agents{display:grid;gap:10px}
.agent{border:1px solid var(--line);border-radius:12px;padding:12px 14px;display:grid;gap:8px}
.agent .top{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.agent .name{font-weight:650}
.agent .meta{color:var(--mute);font-size:12.5px}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:9px;overflow:hidden}
.seg button{border:0;border-radius:0;padding:5px 11px;background:transparent;color:var(--mute)}
.seg button.on{background:var(--blue-soft);color:var(--blue)}
.lanes{display:flex;gap:8px;flex-wrap:wrap}
.lane{font-size:12.5px;border:1px dashed var(--line);border-radius:9px;padding:5px 9px;display:flex;gap:8px;align-items:center}
.empty{color:var(--mute);padding:6px 0}
.waiting{border:1px solid var(--amber);background:var(--amber-soft);border-radius:12px;padding:12px 14px;display:grid;gap:8px}
.waiting .what{font-weight:600}
.settings{display:grid;gap:18px}
.group h3{margin:0 0 6px;font-size:12px;text-transform:uppercase;letter-spacing:.6px;color:var(--mute)}
.setting{display:grid;grid-template-columns:1fr auto;gap:4px 16px;padding:10px 0;border-top:1px solid var(--line);align-items:center}
.setting:first-of-type{border-top:0}
.setting .label{font-weight:600}
.setting .help{grid-column:1;color:var(--mute);font-size:12.5px}
.setting .control{grid-row:1/span 2;grid-column:2;display:flex;align-items:center;gap:8px}
.setting .reset{font-size:12px;color:var(--mute);background:none;border:0;padding:2px 4px;text-decoration:underline}
select,input[type=number],input[type=text]{font:inherit;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:9px;padding:6px 9px}
input[type=number]{width:110px}
.switch{position:relative;width:40px;height:23px;border-radius:999px;background:var(--line);border:0;padding:0}
.switch::after{content:"";position:absolute;top:3px;left:3px;width:17px;height:17px;border-radius:50%;background:#fff;transition:left .15s;box-shadow:0 1px 2px rgba(0,0,0,.25)}
.switch.on{background:var(--blue)} .switch.on::after{left:20px}
table{width:100%;border-collapse:collapse;font-size:13px}
td,th{text-align:left;padding:7px 6px;border-top:1px solid var(--line);vertical-align:top}
th{color:var(--mute);font-weight:600;border-top:0;font-size:12px}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px}
.addrule{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
details.group>summary{cursor:pointer;font-weight:650;padding:6px 0}
.tool{border-top:1px solid var(--line);padding:9px 0;display:grid;gap:5px}
.tool a{color:var(--blue)}
textarea{font:inherit;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:9px;padding:6px 9px;min-width:230px}
.tool select{max-width:280px}
.out{margin:0;background:var(--bg);border:1px solid var(--line);border-radius:9px;padding:9px 11px;max-height:320px;overflow:auto;white-space:pre-wrap;font:12.5px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
.out.bad{border-color:var(--red)}
.toast{position:fixed;bottom:18px;left:50%;transform:translateX(-50%);background:var(--ink);color:var(--bg);padding:9px 16px;border-radius:10px;font-weight:600;opacity:0;transition:opacity .2s;pointer-events:none;max-width:90vw}
.toast.show{opacity:1} .toast.err{background:var(--red);color:#fff}
.offline{display:none;background:var(--red-soft);color:var(--red);padding:8px 20px;text-align:center;font-weight:600}
.offline.show{display:block}
@media (max-width:640px){.setting{grid-template-columns:1fr}.setting .control{grid-row:auto;grid-column:1}}
`;

const SCRIPT = `
"use strict";
var state = null, busy = false, toastTimer = 0;
function el(tag, attrs, children) {
  var node = document.createElement(tag);
  if (attrs) for (var key in attrs) {
    var value = attrs[key];
    if (value === undefined || value === null || value === false) continue;
    if (key === "text") node.textContent = String(value);
    else if (key === "cls") node.className = value;
    else if (key.slice(0, 2) === "on") node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  (children || []).forEach(function (child) { if (child !== null && child !== undefined && child !== false) node.appendChild(typeof child === "string" ? document.createTextNode(child) : child); });
  return node;
}
function toast(message, error) {
  var box = document.getElementById("toast");
  box.textContent = message; box.className = "toast show" + (error ? " err" : "");
  clearTimeout(toastTimer); toastTimer = setTimeout(function () { box.className = "toast"; }, 3200);
}
function ago(iso) {
  if (!iso) return "";
  var s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 5) return "just now"; if (s < 60) return s + " s ago"; if (s < 3600) return Math.round(s / 60) + " min ago";
  return Math.round(s / 3600) + " h ago";
}
function post(path, body) {
  if (busy) return Promise.resolve();
  busy = true;
  return fetch(path, { method: "POST", headers: { "content-type": "application/json", "x-osseo-panel": "1" }, body: JSON.stringify(body), credentials: "same-origin" })
    .then(function (response) { return response.json(); })
    .then(function (result) { toast(result.ok ? result.message : "Not done: " + result.error, !result.ok); return refresh(); })
    .catch(function () { toast("The panel could not reach Osseo.", true); })
    .then(function () { busy = false; });
}
var TOOL_WORDS = { see: "Looked at the screen", click: "Clicked", type: "Typed", key: "Pressed keys", scroll: "Scrolled", drag: "Dragged", open: "Opened", windows: "Listed windows", wait: "Waited", steps: "Ran a plan", ask: "Asked you" };
function activityLine(agent) {
  if (agent.activity && agent.activity.label) return agent.activity.label + " · " + ago(agent.activity.at);
  if (agent.lastTool) return (TOOL_WORDS[agent.lastTool] || agent.lastTool) + " · " + ago(agent.lastAt);
  return "No actions yet";
}
function stateChip(paused, stopped, waiting) {
  if (stopped) return el("span", { cls: "chip red dot", text: "Stopped" });
  if (paused) return el("span", { cls: "chip amber dot", text: "Paused" });
  if (waiting) return el("span", { cls: "chip amber dot", text: "Waiting for you" });
  return el("span", { cls: "chip dot", text: "Running" });
}
function renderHeader() {
  var run = state.runState, box = document.getElementById("global");
  var yours = null;
  if (run.takeover || run.handoff) {
    yours = el("span", { cls: "row" }, [
      el("span", { cls: "chip amber dot", title: run.handoff && run.handoff.message || "", text: run.handoff ? "Agents are waiting: your step (" + run.handoff.kind + ")" : "You have control: agents are held" }),
      el("button", { cls: "primary", text: "I'm done", onclick: function () { if (window.confirm("Let agents act again? Do this only when your own step is finished.")) post("/api/agent", { action: "end-takeover" }); } })
    ]);
  }
  box.replaceChildren.apply(box, [yours,
    run.stopped ? el("span", { cls: "chip red dot", text: "All agents stopped" }) : run.paused ? el("span", { cls: "chip amber dot", text: "All agents paused" }) : yours ? null : el("span", { cls: "chip dot", text: state.agents.length === 0 ? "Ready" : state.agents.length + " agent" + (state.agents.length === 1 ? "" : "s") + " connected" }),
    run.paused || run.stopped
      ? el("button", { cls: "primary", text: run.stopped ? "Clear stop" : "Resume all", onclick: function () { post("/api/agent", { action: "resume" }); } })
      : el("button", { text: "Pause all", onclick: function () { post("/api/agent", { action: "pause" }); } }),
    el("button", { cls: "danger solid", text: "Stop all", disabled: run.stopped, onclick: function () { post("/api/agent", { action: "stop" }); } })
  ].filter(Boolean));
}
function renderWaiting() {
  var box = document.getElementById("waiting-list"), section = document.getElementById("waiting");
  section.hidden = state.confirmations.length === 0;
  document.getElementById("waiting-count").textContent = state.confirmations.length ? String(state.confirmations.length) : "";
  box.replaceChildren.apply(box, state.confirmations.map(function (item) {
    return el("div", { cls: "waiting" }, [
      el("div", { cls: "what", text: item.summary || item.tool }),
      el("div", { cls: "row" }, [
        el("span", { cls: "chip " + (item.riskLevel === "high" ? "red" : "amber"), text: item.riskLevel + " risk" }),
        el("span", { cls: "meta mono", text: item.tool }),
        el("span", { cls: "spacer" }),
        el("button", { cls: "danger", text: "Deny", onclick: function () { post("/api/confirmation", { tokenId: item.tokenId, decision: "deny" }); } }),
        el("button", { cls: "primary", text: "Approve once", onclick: function () { post("/api/confirmation", { tokenId: item.tokenId, decision: "approve" }); } })
      ])
    ]);
  }));
}
function renderAgents() {
  var box = document.getElementById("agents-list");
  document.getElementById("agents-count").textContent = state.agents.length ? String(state.agents.length) : "";
  if (state.agents.length === 0) { box.replaceChildren(el("div", { cls: "empty", text: "No agent is connected. Agents appear here when their app starts an Osseo session." })); return; }
  box.replaceChildren.apply(box, state.agents.map(function (agent) {
    var waiting = agent.activity && agent.activity.outcome === "waiting";
    var where = el("div", { cls: "seg", title: "Where this agent works" }, [
      el("button", { cls: agent.placement === "foreground" ? "on" : "", text: "On my screen", onclick: function () { if (agent.placement !== "foreground") post("/api/agent", { sessionId: agent.sessionId, action: "foreground" }); } }),
      el("button", { cls: agent.placement === "background" ? "on" : "", text: "Background", onclick: function () { if (agent.placement !== "background") post("/api/agent", { sessionId: agent.sessionId, action: "background" }); } })
    ]);
    var held = agent.paused || agent.stopped;
    return el("div", { cls: "agent" }, [
      el("div", { cls: "top" }, [
        el("span", { cls: "name", text: agent.client }),
        stateChip(agent.paused, agent.stopped, waiting),
        agent.display ? el("span", { cls: "chip gray", text: "display " + agent.display }) : null,
        el("span", { cls: "spacer" }),
        where,
        held ? el("button", { cls: "primary small", text: "Resume", onclick: function () { post("/api/agent", { sessionId: agent.sessionId, action: "resume" }); } })
             : el("button", { cls: "small", text: "Pause", onclick: function () { post("/api/agent", { sessionId: agent.sessionId, action: "pause" }); } }),
        el("button", { cls: "danger small", text: "Stop", disabled: agent.stopped, onclick: function () { post("/api/agent", { sessionId: agent.sessionId, action: "stop" }); } })
      ]),
      el("div", { cls: "meta", text: activityLine(agent) + (agent.window ? " — " + agent.window : "") + " · connected " + ago(agent.startedAt) }),
      agent.lanes.length ? el("div", { cls: "lanes" }, agent.lanes.map(function (lane) {
        return el("div", { cls: "lane" }, [
          el("b", { text: "Lane " + lane.lane }),
          el("span", { cls: "meta", text: (lane.activity && lane.activity.label ? lane.activity.label : lane.window || "idle") }),
          lane.paused || lane.stopped
            ? el("button", { cls: "small", text: "Resume", onclick: function () { post("/api/agent", { sessionId: lane.sessionId, action: "resume" }); } })
            : el("button", { cls: "small", text: "Pause", onclick: function () { post("/api/agent", { sessionId: lane.sessionId, action: "pause" }); } })
        ]);
      })) : null
    ]);
  }));
}
function control(setting) {
  var type = setting.type;
  if (type.kind === "toggle") return el("button", { cls: "switch" + (setting.value ? " on" : ""), role: "switch", "aria-checked": setting.value ? "true" : "false", "aria-label": setting.label, "data-key": setting.key, onclick: function () { post("/api/setting", { key: setting.key, value: !setting.value }); } });
  if (type.kind === "number") {
    var input = el("input", { type: "number", min: type.min, max: type.max, step: type.step || 1, value: setting.value, "data-key": setting.key, "aria-label": setting.label });
    input.addEventListener("change", function () { var number = Number(input.value); if (Number.isInteger(number)) post("/api/setting", { key: setting.key, value: number }); });
    return el("span", { cls: "row" }, [input, type.unit ? el("span", { cls: "meta", text: type.unit }) : null]);
  }
  if (type.kind === "text" || type.kind === "list") {
    var shown = type.kind === "list" ? (setting.value || []).join(", ") : setting.value || "";
    var field = el("input", { type: "text", value: shown, size: 28, placeholder: type.placeholder, "data-key": setting.key, "aria-label": setting.label });
    field.addEventListener("change", function () {
      var text = field.value.trim();
      if (text === "") post("/api/setting", { key: setting.key, reset: true });
      else post("/api/setting", { key: setting.key, value: type.kind === "list" ? text.split(",").map(function (item) { return item.trim(); }).filter(Boolean) : text });
    });
    return field;
  }
  if (type.options.length <= 3) return el("div", { cls: "seg" }, type.options.map(function (option) {
    return el("button", { cls: option.value === setting.value ? "on" : "", text: option.label, onclick: function () { if (option.value !== setting.value) post("/api/setting", { key: setting.key, value: option.value }); } });
  }));
  var select = el("select", { "data-key": setting.key, "aria-label": setting.label }, type.options.map(function (option, index) { return el("option", { value: String(index), selected: option.value === setting.value, text: option.label }); }));
  select.addEventListener("change", function () { post("/api/setting", { key: setting.key, value: type.options[Number(select.value)].value }); });
  return select;
}
function renderSettings() {
  var box = document.getElementById("settings-list");
  if (document.activeElement && document.activeElement.tagName === "INPUT" && box.contains(document.activeElement)) return;
  box.replaceChildren.apply(box, state.settingGroups.map(function (group) {
    var items = state.settings.filter(function (setting) { return setting.group === group.id; });
    return el("div", { cls: "group" }, [el("h3", { text: group.title })].concat(items.map(function (setting) {
      return el("div", { cls: "setting" }, [
        el("div", { cls: "label", text: setting.label }),
        el("div", { cls: "control" }, [
          setting.isDefault ? null : el("button", { cls: "reset", text: "Default", title: "Back to the default", onclick: function () { post("/api/setting", { key: setting.key, reset: true }); } }),
          control(setting)
        ]),
        el("div", { cls: "help", text: setting.help })
      ]);
    })));
  }));
}
function renderRules() {
  var policy = state.policy, box = document.getElementById("rules-list");
  var rows = policy.rules.map(function (rule) {
    return el("tr", {}, [
      el("td", {}, [el("span", { cls: "chip " + (rule.decision === "allow" ? "" : rule.decision === "never" ? "red" : "amber"), text: rule.decision })]),
      el("td", { text: rule.action }),
      el("td", { cls: "mono", text: (rule.app ? "app " + rule.app.join(", ") : "") + (rule.site ? (rule.app ? " · " : "") + "site " + rule.site.join(", ") : "") || "everywhere" }),
      el("td", { cls: "meta", text: rule.note || "" }),
      el("td", {}, [rule.managed ? el("span", { cls: "meta", text: "set by your administrator" }) : el("button", { cls: "small danger", text: "Remove", onclick: function () { post("/api/policy", { op: "remove", line: rule.line }); } })])
    ]);
  });
  var children = [];
  if (policy.managedError) children.push(el("div", { cls: "waiting", text: "The administrator's policy (" + policy.managedPath + ") has an error: " + policy.managedError + ". Until it is fixed its last good rules apply, or everything is refused." }));
  if (policy.error) children.push(el("div", { cls: "waiting", text: "policy.toml has an error (line " + policy.error.line + "): " + policy.error.message + ". The last good rules stay in use." }));
  children.push(rows.length
    ? el("table", {}, [el("thead", {}, [el("tr", {}, ["Decision", "Action", "Where", "Note", ""].map(function (title) { return el("th", { text: title }); }))]), el("tbody", {}, rows)])
    : el("div", { cls: "empty", text: "No rules yet. Built in: Osseo asks before anything is sent, uploaded, deleted or paid." }));
  box.replaceChildren.apply(box, children);
}
function renderHealth() {
  var box = document.getElementById("health-list");
  document.getElementById("version").textContent = "v" + state.version;
  if (state.failures.length === 0) { box.replaceChildren(el("div", { cls: "empty", text: "No unexpected tool failures in the last 7 days." })); return; }
  box.replaceChildren(el("table", {}, [
    el("thead", {}, [el("tr", {}, ["Times", "Tool", "Reason", "Last"].map(function (title) { return el("th", { text: title }); }))]),
    el("tbody", {}, state.failures.map(function (group) {
      return el("tr", { title: group.sample || "" }, [el("td", { text: String(group.count) }), el("td", { cls: "mono", text: group.tool }), el("td", { cls: "mono", text: group.errorCode }), el("td", { cls: "meta", text: ago(group.lastSeen) })]);
    }))
  ]));
}
function toolCard(action) {
  var inputs = {};
  var fields = action.fields.map(function (field) {
    var input = field.options
      ? el("select", { "aria-label": field.label }, [el("option", { value: "", text: field.options.length ? field.label + "…" : "nothing yet" })].concat(field.options.map(function (option) { return el("option", { value: option.value, text: option.label }); })))
      : field.lines ? el("textarea", { rows: 2, placeholder: field.label, "aria-label": field.label })
      : el("input", { type: "text", placeholder: field.label, "aria-label": field.label });
    inputs[field.name] = input;
    return input;
  });
  var out = el("pre", { cls: "out" }); out.hidden = true;
  var button = el("button", { cls: "small", text: "Run", "aria-label": action.label, onclick: function () {
    if (action.confirm && !window.confirm(action.confirm)) return;
    var values = {}; Object.keys(inputs).forEach(function (name) { values[name] = inputs[name].value; });
    button.disabled = true; button.textContent = "Running…";
    fetch("/api/run", { method: "POST", headers: { "content-type": "application/json", "x-osseo-panel": "1" }, body: JSON.stringify({ id: action.id, values: values }), credentials: "same-origin" })
      .then(function (response) { return response.json(); })
      .then(function (result) {
        out.hidden = false;
        out.className = "out" + (result.ok && result.succeeded ? "" : " bad");
        out.textContent = result.ok ? "$ " + result.command + "\\n" + (result.output || "(done)") : result.error;
        refresh(); loadTools(action.id);
      })
      .catch(function () { toast("The panel could not reach Osseo.", true); })
      .then(function () { button.disabled = false; button.textContent = "Run"; });
  } });
  return el("div", { cls: "tool", "data-id": action.id }, [
    el("div", { cls: "row" }, [el("b", { text: action.label }), el("span", { cls: "spacer" })].concat(fields, [button])),
    action.help ? el("div", { cls: "meta", text: action.help }) : null,
    out
  ]);
}
function loadTools(ran) {
  return fetch("/api/actions", { credentials: "same-origin" }).then(function (response) { return response.json(); }).then(function (value) {
    var box = document.getElementById("tools-list");
    if (ran) {
      // Only the choice lists change (a new workflow, a forgotten lesson): keep the shown output where it is.
      value.actions.forEach(function (action) {
        var card = box.querySelector('[data-id="' + action.id + '"]');
        if (!card) return;
        var selects = card.querySelectorAll("select");
        action.fields.filter(function (field) { return field.options; }).forEach(function (field, index) {
          var select = selects[index], chosen = select.value;
          select.replaceChildren.apply(select, [el("option", { value: "", text: field.options.length ? field.label + "…" : "nothing yet" })].concat(field.options.map(function (option) { return el("option", { value: option.value, text: option.label }); })));
          select.value = chosen;
        });
      });
      return;
    }
    var groups = [];
    value.actions.forEach(function (action) { if (groups.indexOf(action.group) < 0) groups.push(action.group); });
    box.replaceChildren.apply(box, groups.map(function (group) {
      var cards = value.actions.filter(function (action) { return action.group === group; }).map(toolCard);
      if (group === "Records") cards.unshift(el("div", { cls: "tool" }, [el("div", { cls: "row" }, [el("b", { text: "Download every action (CSV)" }), el("span", { cls: "spacer" }), el("a", { href: "/api/audit.csv?since=30d", download: "", text: "last 30 days" }), el("a", { href: "/api/audit.csv?since=365d", download: "", text: "last year" })])]));
      return el("details", { cls: "group" }, [el("summary", { text: group })].concat(cards));
    }));
  }).catch(function () {});
}
function render() {
  renderHeader(); renderWaiting(); renderAgents(); renderSettings(); renderRules(); renderHealth();
}
function refresh() {
  return fetch("/api/state", { credentials: "same-origin" }).then(function (response) {
    if (response.status === 401) { document.getElementById("offline").textContent = "This panel is locked. Open it again with: osseo panel"; throw new Error("locked"); }
    return response.json();
  }).then(function (value) { state = value; document.getElementById("offline").className = "offline"; render(); })
    .catch(function () { document.getElementById("offline").className = "offline show"; });
}
function buildRuleForm() {
  var form = document.getElementById("rule-form");
  var action = el("select", { "aria-label": "Action" }, ["send", "upload", "delete", "pay", "navigate", "type", "click", "any"].map(function (value) { return el("option", { value: value, text: value }); }));
  var decision = el("select", { "aria-label": "Decision" }, [["ask", "Ask me"], ["allow", "Allow without asking"], ["never", "Never"]].map(function (pair) { return el("option", { value: pair[0], text: pair[1] }); }));
  var app = el("input", { type: "text", placeholder: "app (optional)", "aria-label": "App", size: 14 });
  var site = el("input", { type: "text", placeholder: "site, e.g. github.com", "aria-label": "Site", size: 18 });
  var note = el("input", { type: "text", placeholder: "note", "aria-label": "Note", size: 16 });
  form.replaceChildren(decision, action, app, site, note, el("button", { cls: "primary", text: "Add rule", onclick: function () {
    post("/api/policy", { op: "add", action: action.value, decision: decision.value, app: app.value, site: site.value, note: note.value }).then(function () { app.value = ""; site.value = ""; note.value = ""; });
  } }));
}
buildRuleForm();
loadTools();
refresh();
setInterval(function () { if (!document.hidden && !busy) refresh(); }, 2000);
`;

export function panelPage(nonce: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Osseo control panel</title>
<link rel="icon" href="data:,">
<style nonce="${nonce}">${STYLE}</style></head>
<body>
<div id="offline" class="offline">Osseo is not answering. Is the panel still running? Open it again with: osseo panel</div>
<header><div class="bar">
  <div class="brand">Osseo <small id="version"></small></div>
  <nav><a href="#agents">Agents</a><a href="#settings">Settings</a><a href="#rules">Rules</a><a href="#tools">Tools</a><a href="#health">Health</a></nav>
  <div class="spacer"></div>
  <div class="row" id="global"></div>
</div></header>
<main>
  <section id="waiting" hidden><h2>Waiting for you <span class="count" id="waiting-count"></span></h2><div class="agents" id="waiting-list"></div></section>
  <section id="agents"><h2>Agents <span class="count" id="agents-count"></span></h2><div class="agents" id="agents-list"></div></section>
  <section id="settings"><h2>Settings <span class="count">changes apply to agent sessions that start after them</span></h2><div class="settings" id="settings-list"></div></section>
  <section id="rules"><h2>Rules <span class="count">policy.toml · first match wins</span></h2><div id="rules-list"></div><div class="addrule" id="rule-form"></div></section>
  <section id="tools"><h2>Tools <span class="count">everything the osseo command does day to day</span></h2><div class="settings" id="tools-list"></div></section>
  <section id="health"><h2>Health <span class="count">unexpected tool failures, last 7 days</span></h2><div id="health-list"></div></section>
</main>
<div id="toast" class="toast" role="status" aria-live="polite"></div>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
}
