import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { SessionView } from "./sessions.ts";

// The browser view of the daemon: the task tree of all projects, laid out after
// the v1 prototype (docs/prototypes/task-tree.html, D22).
export const page = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Workbay</title>
<style>
:root{--bg:#f4f6f7;--panel:#fff;--ink:#17202a;--muted:#5f6b76;--line:#d9dfe3;--accent:#0f6e73;--accent-ink:#fff;--soft:#e3eff0;--ok:#2f8a4c;--warn:#b97a0b;--bad:#c23b3b;--info:#3a63b8;--wait:#8a4fb3;--font:system-ui,sans-serif;--mono:ui-monospace,monospace;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#121619;--panel:#1a2024;--ink:#e6eaed;--muted:#97a3ad;--line:#2b343a;--accent:#4fb3b8;--accent-ink:#0b1a1b;--soft:#1f3133;--ok:#5fc07c;--warn:#e0a63a;--bad:#e36a6a;--info:#7a9ee6;--wait:#b78ad9;color-scheme:dark}}
body{background:var(--bg);color:var(--ink);font:14px/1.45 var(--font);margin:0;padding:10px 16px 24px}
button{font:inherit;color:inherit;background:none;border:1px solid var(--line);border-radius:6px;padding:3px 9px;cursor:pointer}
button:hover{border-color:var(--accent)}
.toolbar{display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap}
.toolbar .on{background:var(--accent);color:var(--accent-ink);border-color:var(--accent)}
.toolbar .legend{margin-left:auto;font:12px var(--mono);color:var(--muted)}
.proj{margin-bottom:14px}
.proj>h2{font-size:13px;margin:10px 0 6px;display:flex;gap:8px;align-items:center}
.proj>h2 .count{color:var(--muted);font-weight:400}
.dot{width:10px;height:10px;border-radius:3px;display:inline-block}
.error{color:var(--bad)}
.node{display:flex;align-items:flex-start;gap:8px;padding:5px 8px;border-radius:6px;cursor:pointer;position:relative}
.node:hover{background:var(--soft)}
.node.sel{background:var(--soft);outline:1px solid var(--accent);border-radius:6px 6px 0 0}
.node.dim{opacity:.45}
.node .tog{width:14px;color:var(--muted);flex:none;font-family:var(--mono)}
.node .num{color:var(--muted);font:12px var(--mono);flex:none;width:36px}
.node .title{flex:1;min-width:0}
.node .title .t{display:block}
.node .meta{display:flex;flex-wrap:wrap;gap:4px;margin-top:2px}
.edge{position:absolute;left:-2px;top:0;bottom:0;width:3px;border-radius:2px;background:var(--bad);opacity:.6}
.pill{font-size:11px;padding:0 7px;border-radius:999px;border:1px solid var(--line);line-height:18px;white-space:nowrap}
.pill.stage{border-color:transparent;color:#fff;background:#55616b}
.pill.s-needs-triage{background:var(--warn)}.pill.s-ready-for-agent{background:var(--accent)}.pill.s-in-progress{background:var(--info)}
.pill.s-ready-for-human{background:var(--wait)}.pill.s-done{background:var(--ok)}.pill.s-wayfinder-map{background:#6b5b95}
.pill.blocker{color:var(--bad);border-color:var(--bad)}
.pill.blocks,.pill.age{color:var(--muted)}
.pill.age{border-color:transparent}
.pill.substate{background:var(--bg)}
.actbar{height:34px;box-sizing:border-box;display:flex;gap:6px;align-items:center;padding:0 8px 0 58px;background:var(--soft);border:1px solid var(--accent);border-top:none;border-radius:0 0 6px 6px;margin:0 -1px 2px}
.actbar button{padding:2px 9px;font-size:12px;background:var(--panel)}
.actbar .none,.actbar .hint{font-size:12px;color:var(--muted)}
.actbar .hint{margin-left:auto}
.now{display:flex;gap:6px;flex-wrap:wrap;align-items:center;min-height:28px;margin-bottom:8px;padding:4px 8px;background:var(--panel);border:1px solid var(--line);border-radius:6px}
.now .label{font-size:12px;font-weight:600;color:var(--muted)}
.now .none{font-size:12px;color:var(--muted)}
.now .session{font:12px var(--mono);padding:1px 8px;border-radius:999px;border:1px solid var(--line);display:flex;gap:6px;align-items:center;color:inherit;text-decoration:none}
.now .session.waiting{background:var(--wait);color:#fff;border-color:var(--wait);font-weight:600}
.now .run{font:12px var(--mono);padding:1px 8px;border-radius:999px;border:1px solid var(--line);display:flex;gap:6px;align-items:center}
.header{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:8px;font:12px var(--mono)}
.header:empty{display:none}
.meter{display:flex;gap:5px;align-items:center}
.meter .bar{width:80px;height:8px;border-radius:4px;background:var(--line);overflow:hidden}
.meter .fill{height:100%;background:var(--ok)}
.meter.warn .fill{background:var(--warn)}.meter.stop .fill{background:var(--bad)}
.badge{padding:0 7px;border-radius:999px;border:1px solid var(--line)}
.badge.ok{color:var(--ok);border-color:var(--ok)}.badge.warn{color:var(--warn);border-color:var(--warn)}.badge.error{color:var(--bad);border-color:var(--bad)}
.executor{display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin:4px 0}.executor ul{flex-basis:100%;margin:2px 0}
.layout{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:14px;align-items:start}
.side{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:6px 10px}
.side .tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);margin:0 -10px 6px;padding:0 10px}
.side .tabs .on{border-bottom:2px solid var(--accent);font-weight:600}
.side .tabs button{border:none;border-radius:0;padding:4px 6px}
.inbox h3{font-size:12px;margin:8px 0 4px;display:flex;gap:6px;align-items:center}
.inbox .item{display:block;width:100%;text-align:left;margin-bottom:4px;padding:4px 8px}
.inbox .row{display:flex;gap:4px;align-items:flex-start}.inbox .row .item{flex:1}.inbox .row .dismiss{font-size:11px;padding:2px 6px}
.inbox .item .what{font:12px var(--mono);color:var(--muted)}
.inbox .item.waiting .what{color:var(--wait);font-weight:600}.inbox .item.failure .what{color:var(--bad)}
.inbox .card{border:1px solid var(--line,#ccc);border-radius:4px;padding:6px 8px;margin-bottom:6px;font-size:12px}
.inbox .card .what{color:var(--wait);font-weight:600}.inbox .card ol,.inbox .card .parents{color:var(--muted);margin:4px 0}
.inbox .card .options button.rec{font-weight:600}.inbox .card textarea{width:100%;box-sizing:border-box}
.inbox .none{font-size:12px;color:var(--muted)}
.kids{margin-left:22px;border-left:1px dashed var(--line);padding-left:6px}
</style>
</head>
<body>
<div class="header" id="header"></div>
<div class="toolbar">
  <button id="focus" title="Only tickets with an active session, and their parent chains">Focus: my sessions</button>
  <button id="hide-blocked">Hide blocked</button>
  <button id="show-closed">Show closed</button>
  <span class="legend">● stage · ⛔ blocker · ▶ session · ⚙ run</span>
</div>
<div class="now" id="now"><span class="label">Now</span></div>
<div class="layout">
<main id="projects"><p>Loading…</p></main>
<aside class="side"><div class="tabs"><button class="on" id="inbox-tab">Inbox</button></div><div class="inbox" id="inbox"></div></aside>
</div>
<script>
const root = document.getElementById("projects");
const now = document.getElementById("now");
const headerBar = document.getElementById("header");
const inboxPanel = document.getElementById("inbox");
const filters = { focus: false, hideBlocked: false, showClosed: false };
const collapsed = new Set();
let selected;
let projects = [];
let runs = [];
let sessions = [];
let header = { limits: null, plugins: [] };
let inbox = [];

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

/** The project's own color: the only color in the tree that is not a stage's. */
function colorOf(name) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)) % 360;
  return "hsl(" + hash + " 55% 40%)";
}

function ageOf(updatedAt) {
  const minutes = Math.max(0, (Date.now() - Date.parse(updatedAt)) / 60000);
  if (minutes < 60) return Math.floor(minutes) + "m";
  if (minutes < 60 * 24) return Math.floor(minutes / 60) + "h";
  return Math.floor(minutes / 60 / 24) + "d";
}

function renderProject(project) {
  const byId = new Map(project.tickets.map((ticket) => [ticket.id, ticket]));
  // A blocker the tracker did not list still blocks: only a closed one lets the ticket go.
  const openBlockers = (ticket) => ticket.blockedBy.filter((id) => byId.get(id)?.state !== "closed");
  const focused = new Set();
  for (const ticket of project.tickets) {
    if (ticket.substate === undefined) continue;
    // A parent cycle in the tracker stops the walk at a ticket it already visited.
    for (let link = ticket; link !== undefined && !focused.has(link.id); link = byId.get(link.parent)) focused.add(link.id);
  }
  const key = (ticket) => project.name + "#" + ticket.id;

  // The tree is laid out before it is drawn, so a collapsed ticket still places its whole subtree.
  const childrenOf = new Map();
  const placed = new Set();
  function place(ticket) {
    placed.add(ticket.id);
    // A parent cycle in the tracker stops the walk down at a ticket already in the tree.
    const children = ticket.children.map((id) => byId.get(id)).filter((child) => child !== undefined && !placed.has(child.id));
    for (const child of children) placed.add(child.id);
    childrenOf.set(ticket.id, children);
    for (const child of children) place(child);
  }
  const roots = [];
  // A ticket whose parent the tracker did not list is a root, so nothing drops out of the tree.
  for (const ticket of project.tickets) {
    if (byId.has(ticket.parent)) continue;
    roots.push(ticket);
    place(ticket);
  }
  // A ticket in a parent cycle reaches no root, so it is a root itself.
  for (const ticket of project.tickets) {
    if (placed.has(ticket.id)) continue;
    roots.push(ticket);
    place(ticket);
  }

  function nodeOf(ticket) {
    const wrap = el("div", "branch");
    const blockers = openBlockers(ticket);
    const hidden = (ticket.state === "closed" && !filters.showClosed) || (filters.hideBlocked && blockers.length > 0);
    const children = childrenOf.get(ticket.id);
    if (hidden && children.length === 0) return wrap;

    const row = el("div", "node");
    row.dataset.id = ticket.id;
    if (blockers.length > 0) {
      row.classList.add("blocked");
      row.append(el("span", "edge"));
    }
    if (key(ticket) === selected) row.classList.add("sel");
    if (filters.focus && !focused.has(ticket.id)) row.classList.add("dim");
    const open = !collapsed.has(key(ticket));
    const toggle = el("span", "tog", children.length > 0 ? (open ? "▾" : "▸") : "");
    const title = el("span", "title");
    const meta = el("span", "meta");
    const stage = el("span", "pill stage s-" + ticket.stage.replace(/[^a-z0-9-]/gi, "-"), ticket.stage);
    meta.append(stage);
    for (const label of ticket.labels) {
      if (label === ticket.stage || label.endsWith(":" + ticket.stage)) continue;
      meta.append(el("span", "pill label", label));
    }
    if (ticket.substate !== undefined) meta.append(el("span", "pill substate", ticket.substate));
    for (const flag of ticket.flags ?? []) meta.append(el("span", "pill flag", "⚠ " + flag));
    for (const id of blockers) meta.append(el("span", "pill blocker", "⛔ #" + id));
    if (ticket.blocking.length > 0) meta.append(el("span", "pill blocks", "blocks " + ticket.blocking.map((id) => "#" + id).join(", ")));
    for (const assignee of ticket.assignees) meta.append(el("span", "pill assignee", "👤 " + assignee));
    if (ticket.followUpOf !== undefined) meta.append(el("span", "pill follow-up", "follow-up of #" + ticket.followUpOf));
    meta.append(el("span", "pill age", ageOf(ticket.updatedAt)));
    title.append(el("span", "t", ticket.title), meta);
    row.append(toggle, el("span", "num", "#" + ticket.id), title);
    row.addEventListener("click", (event) => {
      if (event.target === toggle && children.length > 0) {
        if (open) collapsed.add(key(ticket));
        else collapsed.delete(key(ticket));
      } else {
        selected = selected === key(ticket) ? undefined : key(ticket);
      }
      draw();
    });
    wrap.append(row);

    if (key(ticket) === selected) {
      // The bar keeps its place and height whether the stage has actions or not.
      const bar = el("div", "actbar");
      const actions = project.stages[ticket.stage]?.actions ?? [];
      if (actions.length === 0) bar.append(el("span", "none", "No actions in this stage"));
      for (const action of actions) {
        const button = el("button", "action", action.label);
        button.dataset.action = action.id;
        button.addEventListener("click", async () => {
          button.disabled = true;
          // Opened inside the click, before the await, so the browser does not block it as a popup.
          const tab = action.kind === "pty" ? window.open("", "_blank") : null;
          const path = [project.name, "tickets", ticket.id, "actions", action.id].map(encodeURIComponent).join("/");
          const response = await fetch("/api/projects/" + path, { method: "POST" });
          const body = await response.json();
          if (!response.ok) {
            tab?.close();
            alert(body.error);
          } else if (tab) tab.location = body.url;
          button.disabled = false;
        });
        bar.append(button);
      }
      bar.append(el("span", "hint", ticket.stage));
      wrap.append(bar);
    }
    if (children.length > 0 && open) {
      const kids = el("div", "kids");
      for (const child of children) kids.append(nodeOf(child));
      wrap.append(kids);
    }
    return wrap;
  }

  const section = el("section", "proj");
  section.dataset.project = project.name;
  const heading = el("h2");
  const dot = el("span", "dot");
  dot.style.background = colorOf(project.name);
  const openCount = project.tickets.filter((ticket) => ticket.state === "open").length;
  heading.append(dot, el("span", "name", project.name), el("span", "count", openCount + " open"));
  section.append(heading, executorBar(project));
  if (project.configError) section.append(el("p", "error config-error", "Config broken, running last good version: " + project.configError));
  if (project.error) section.append(el("p", "error", project.error));
  for (const root of roots) section.append(nodeOf(root));
  return section;
}

/** The executor's state with its start, soft stop and hard stop; a failed preflight lists its problems. */
function executorBar(project) {
  const executor = project.executor ?? { status: "stopped" };
  const bar = el("div", "executor");
  bar.append(el("span", "badge executor-status", "executor: " + executor.status));
  const call = (path, body) => async () => {
    await fetch("/api/projects/" + encodeURIComponent(project.name) + "/executor/" + path, { method: "POST", body: JSON.stringify(body) });
    load();
  };
  const button = (label, className, onClick, disabled) => {
    const node = el("button", className, label);
    node.disabled = disabled;
    node.addEventListener("click", onClick);
    bar.append(node);
  };
  button("Start", "executor-start", call("start", {}), executor.status !== "stopped");
  button("Soft stop", "executor-soft", call("stop", { mode: "soft" }), executor.status !== "running");
  button("Hard stop", "executor-hard", call("stop", { mode: "hard" }), executor.status === "stopped");
  if (executor.problems && executor.problems.length > 0) {
    const list = el("ul", "error preflight");
    for (const problem of executor.problems) list.append(el("li", "", problem));
    bar.append(el("span", "error", "Preflight failed:"), list);
  }
  return bar;
}

/** The Now strip: every active session and run of every project; sessions waiting for input come first, lit. */
function drawNow() {
  now.replaceChildren(el("span", "label", "Now"));
  if (runs.length === 0 && sessions.length === 0) now.append(el("span", "none", "Nothing running"));
  for (const session of sessions) {
    const chip = el("a", "session" + (session.waiting ? " waiting" : ""));
    chip.href = session.url;
    chip.target = "_blank";
    chip.dataset.project = session.project;
    chip.dataset.ticket = session.ticket;
    if (session.lastMessage) chip.title = session.lastMessage;
    const dot = el("span", "dot");
    dot.style.background = colorOf(session.project);
    chip.append(dot, el("span", "", session.project + " #" + session.ticket + " · ▶ " + session.action + (session.waiting ? " · waiting" : "")));
    now.append(chip);
  }
  for (const run of runs) {
    const chip = el("span", "run");
    chip.dataset.project = run.project;
    chip.dataset.ticket = run.ticket;
    const dot = el("span", "dot");
    dot.style.background = colorOf(run.project);
    chip.append(dot, el("span", "", run.project + " #" + run.ticket + " · ⚙ run · " + run.role + (run.phase ? " · " + run.phase : "") + (run.model ? " · " + run.model : "") + (run.note ? " · " + run.note : "")));
    now.append(chip);
  }
}

function meter({ label, percent, warn, stop, resetsAt }) {
  const level = percent === undefined ? "" : stop !== undefined && percent >= stop ? " stop" : warn !== undefined && percent >= warn ? " warn" : "";
  const node = el("span", "meter" + level);
  node.dataset.label = label;
  const bar = el("span", "bar");
  const fill = el("span", "fill");
  fill.style.width = Math.min(percent ?? 0, 100) + "%";
  bar.append(fill);
  node.append(el("span", "", label), bar, el("span", "", percent === undefined ? "?" : percent.toFixed(0) + "%"));
  if (resetsAt) node.title = "resets " + new Date(resetsAt).toLocaleString();
  return node;
}

/** The header: the Claude plan windows, then each plugin's meters, texts and badges. */
function drawHeader() {
  headerBar.replaceChildren();
  const { limits } = header;
  if (limits) {
    headerBar.append(meter({ label: "5h", percent: limits.fiveHour.percent, warn: limits.stops.fiveHour - 15, stop: limits.stops.fiveHour, resetsAt: limits.fiveHour.resetsAt }));
    headerBar.append(meter({ label: "7d", percent: limits.sevenDay.percent, warn: limits.stops.sevenDay - 15, stop: limits.stops.sevenDay, resetsAt: limits.sevenDay.resetsAt }));
  }
  for (const { project, plugin, elements } of header.plugins) {
    for (const element of elements) {
      const node = element.kind === "meter" ? meter(element) : el("span", element.kind === "badge" ? "badge " + element.level : "text", element.text);
      node.dataset.plugin = plugin;
      node.title = node.title || project + " · " + plugin;
      headerBar.append(node);
    }
  }
}

/** The Inbox tab: a section per project, items in the project's priority order; a click opens the session or the ticket. */
function drawInbox() {
  inboxPanel.replaceChildren();
  if (inbox.length === 0) inboxPanel.append(el("p", "none", "Nothing waits for you"));
  for (const { project, items } of inbox) {
    const section = el("section", "inbox-project");
    section.dataset.inbox = project;
    const heading = el("h3");
    const dot = el("span", "dot");
    dot.style.background = colorOf(project);
    heading.append(dot, el("span", "", project));
    section.append(heading);
    for (const item of items) {
      if (item.kind === "question") {
        section.append(questionCard(project, item));
        continue;
      }
      const button = el("button", "item " + item.kind);
      button.dataset.id = item.id;
      button.title = item.reason;
      button.append(el("div", "", "#" + item.ticket + " " + item.title), el("div", "what", item.kind + " · " + item.reason));
      button.addEventListener("click", () => {
        if (item.url) return window.open(item.url, "_blank");
        selected = project + "#" + item.ticket;
        draw();
        root.querySelector('section[data-project="' + CSS.escape(project) + '"] .node[data-id="' + CSS.escape(item.ticket) + '"]')?.scrollIntoView({ block: "nearest" });
      });
      if (item.kind !== "failure" && item.kind !== "follow-up") {
        section.append(button);
        continue;
      }
      // A sibling of the item, so its click neither opens the session nor selects the ticket; the inbox-changed broadcast redraws.
      const dismiss = el("button", "dismiss", "Dismiss");
      dismiss.addEventListener("click", () => fetch("/api/inbox/" + encodeURIComponent(item.id) + "/dismiss", { method: "POST" }));
      const row = el("div", "row");
      row.append(button, dismiss);
      section.append(row);
    }
    inboxPanel.append(section);
  }
}

/** A question of an AFK run: the operator picks an option or writes, then sends it back to the agent or to triage. */
function questionCard(project, item) {
  const { question, steps, options, recommended } = item.question;
  const card = el("div", "card question");
  card.dataset.id = item.id;
  card.append(el("div", "", project + " · #" + item.ticket + " " + item.title));
  if (item.parents.length > 0) card.append(el("div", "parents", item.parents.map((parent) => "#" + parent.id + " " + parent.title).join(" ← ")));
  card.append(el("div", "what", question));
  if (steps.length > 0) {
    const list = el("ol", "steps");
    for (const step of steps) list.append(el("li", "", step));
    card.append(list);
  }
  const text = el("textarea");
  text.rows = 2;
  text.placeholder = "Your answer";
  const choices = el("div", "options");
  for (const option of options) {
    const button = el("button", option === recommended ? "rec" : "", option === recommended ? option + " (recommended)" : option);
    button.addEventListener("click", () => (text.value = option));
    choices.append(button);
  }
  const send = (to) => async () => {
    if (text.value.trim() === "") return text.focus();
    await fetch("/api/inbox/" + encodeURIComponent(item.id) + "/answer", { method: "POST", body: JSON.stringify({ answer: text.value, to }) });
  };
  const agent = el("button", "to-agent", "Return to agent");
  agent.addEventListener("click", send("agent"));
  const triage = el("button", "to-triage", "Back to triage");
  triage.addEventListener("click", send("triage"));
  card.append(choices, text, agent, triage);
  return card;
}

function draw() {
  drawHeader();
  drawNow();
  drawInbox();
  root.replaceChildren();
  if (projects.length === 0) root.append(el("p", "", "No projects. Run: workbay project add <path>"));
  for (const project of projects) root.append(renderProject(project));
}

async function load() {
  [projects, runs, sessions, header, inbox] = await Promise.all([fetch("/api/projects"), fetch("/api/runs"), fetch("/api/now"), fetch("/api/header"), fetch("/api/inbox")].map(async (response) => (await response).json()));
  draw();
}

for (const [id, name] of [["focus", "focus"], ["hide-blocked", "hideBlocked"], ["show-closed", "showClosed"]]) {
  const button = document.getElementById(id);
  button.addEventListener("click", () => {
    filters[name] = !filters[name];
    button.classList.toggle("on", filters[name]);
    draw();
  });
}

function listen() {
  const socket = new WebSocket("ws://" + location.host + "/api/events");
  socket.onmessage = load;
  socket.onclose = () => setTimeout(listen, 1000);
}

load();
listen();
</script>
</body>
</html>
`;

const resolve = createRequire(import.meta.url).resolve;
const xtermAssets = {
  "xterm.js": resolve("@xterm/xterm"),
  "xterm.css": join(dirname(dirname(resolve("@xterm/xterm"))), "css", "xterm.css"),
  "addon-fit.js": resolve("@xterm/addon-fit"),
};

export type XtermAsset = keyof typeof xtermAssets;

export function isXtermAsset(name: string): name is XtermAsset {
  return Object.hasOwn(xtermAssets, name);
}

export function xtermAsset(name: XtermAsset): Promise<Buffer> {
  return readFile(xtermAssets[name]);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** A session's tab: an xterm.js terminal on the session's socket, titled \`project · #ticket · type · status\`, beside the ticket's context panel (D21). */
export function sessionPage(session: SessionView): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(session.title)}</title>
<link rel="stylesheet" href="/assets/xterm.css">
<style>
html,body{margin:0;height:100%;background:#000}
body{display:flex}
#terminal{flex:1;min-width:0;height:100%}
#context{width:360px;flex:none;overflow-y:auto;box-sizing:border-box;padding:10px 12px;background:#f4f6f7;color:#17202a;font:13px/1.45 system-ui,sans-serif}
#context h1{font-size:15px;margin:4px 0 6px}
#context h2{font-size:11px;text-transform:uppercase;color:#5f6b76;margin:12px 0 4px}
#context .doing{background:#e3eff0;border-radius:6px;padding:6px 8px;white-space:pre-wrap}
#context .pill{display:inline-block;font:11px ui-monospace,monospace;border:1px solid #d9dfe3;border-radius:9px;padding:0 6px;margin:0 4px 2px 0}
#context .stage{background:#0f6e73;color:#fff;border-color:#0f6e73}
#context .body,#context .comment .text{white-space:pre-wrap;margin:0}
#context .link{display:block}
#context .comment{border-top:1px solid #d9dfe3;padding:4px 0}
#context .author{color:#5f6b76;font-size:11px}
#context button{font:inherit;border:1px solid #d9dfe3;border-radius:6px;padding:3px 9px;margin:0 4px 4px 0;background:#fff;cursor:pointer}
#context textarea{width:100%;box-sizing:border-box;min-height:60px;font:inherit}
</style>
</head>
<body>
<div id="terminal"></div>
<aside id="context"><p>Loading…</p></aside>
<script src="/assets/xterm.js"></script>
<script src="/assets/addon-fit.js"></script>
<script>
const id = ${JSON.stringify(session.id).replace(/</g, "\\u003c")};
const term = new Terminal({ cursorBlink: true, fontFamily: "ui-monospace, monospace" });
const fitAddon = new FitAddon.FitAddon();
term.loadAddon(fitAddon);
term.open(document.getElementById("terminal"));
const socket = new WebSocket(location.origin.replace(/^http/, "ws") + "/api/sessions/" + encodeURIComponent(id) + "/pty");
const send = (message) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
function fit() {
  fitAddon.fit();
  send({ type: "resize", cols: term.cols, rows: term.rows });
}
socket.addEventListener("open", fit);
addEventListener("resize", fit);
socket.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  if (message.type === "data") term.write(message.data);
  if (message.type === "status") document.title = message.title;
});
term.onData((data) => send({ type: "input", data }));
term.focus();

const panel = document.getElementById("context");
// One textarea for the page's life: a redraw moves it, so the draft, the focus and the caret survive.
const field = document.createElement("textarea");
field.placeholder = "Comment";
let project;

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function links(className, heading, tickets) {
  const section = el("section", className);
  if (tickets.length === 0) return section;
  section.append(el("h2", "", heading));
  for (const ticket of tickets) section.append(el("span", "link", "#" + ticket.id + (ticket.title ? " " + ticket.title : "")));
  return section;
}

function projectPath(context, ...rest) {
  return "/api/projects/" + [context.session.project, ...rest].map(encodeURIComponent).join("/");
}

function drawPanel(context) {
  // Read before the field moves into the new comments section: moving it drops the focus.
  const typing = document.activeElement === field;
  const { selectionStart, selectionEnd } = field;
  const { session, ticket } = context;
  const goal = session.action + ": " + ticket.title;
  const doing = el("p", "doing", [ticket.stage, goal, session.lastMessage].filter(Boolean).join(" · "));
  const labels = el("div", "labels");
  for (const label of ticket.labels) if (label !== ticket.stage && !label.endsWith(":" + ticket.stage)) labels.append(el("span", "pill", label));

  const actions = el("div", "actions");
  for (const action of context.actions) {
    const button = el("button", "action", action.label);
    button.dataset.action = action.id;
    button.addEventListener("click", async () => {
      button.disabled = true;
      // Opened inside the click, before the await, so the browser does not block it as a popup.
      const tab = action.kind === "pty" ? window.open("", "_blank") : null;
      const response = await fetch(projectPath(context, "tickets", ticket.id, "actions", action.id), { method: "POST" });
      const body = await response.json();
      if (!response.ok) {
        tab?.close();
        alert(body.error);
      } else if (tab) tab.location = body.url;
      button.disabled = false;
      loadPanel();
    });
    actions.append(button);
  }

  const comments = el("section", "comments");
  comments.append(el("h2", "", "Comments"));
  for (const comment of ticket.comments) {
    const item = el("div", "comment");
    item.append(el("div", "author", comment.author + " · " + comment.createdAt), el("p", "text", comment.body));
    comments.append(item);
  }
  const post = el("button", "send", "Comment");
  post.addEventListener("click", async () => {
    if (field.value.trim() === "") return;
    post.disabled = true;
    const response = await fetch(projectPath(context, "tasks", ticket.id, "comments"), { method: "POST", body: JSON.stringify({ body: field.value }) });
    post.disabled = false;
    if (!response.ok) return alert((await response.json()).error);
    field.value = "";
  });
  comments.append(field, post);

  const history = el("section", "history");
  history.append(el("h2", "", "History"));
  for (const entry of context.history) {
    const times = entry.startedAt + (entry.endedAt ? " → " + entry.endedAt : "");
    history.append(el("div", "entry", [entry.kind, entry.type, entry.status, times].join(" · ")));
  }

  const verification = el("section", "verification");
  verification.append(el("h2", "", "Verification"));
  for (const flag of context.verification.flags) verification.append(el("div", "flag", "⚠ " + flag));
  for (const criterion of context.verification.criteria) {
    verification.append(el("div", "criterion" + (criterion.checked ? " checked" : ""), (criterion.checked ? "☑ " : "☐ ") + criterion.text));
  }
  if (context.verification.section) verification.append(el("p", "plan", context.verification.section));
  for (const entry of context.verification.report ?? []) {
    verification.append(el("div", "report " + entry.result, [entry.result, entry.item, entry.evidence].join(" · ")));
  }

  const heading = el("h1");
  heading.append(el("span", "num", "#" + ticket.id + " "), el("span", "title", ticket.title));
  const resume = el("button", "resume", "Resume");
  resume.hidden = session.status === "running";
  resume.addEventListener("click", async () => {
    resume.disabled = true;
    const response = await fetch("/api/sessions/" + encodeURIComponent(id) + "/resume", { method: "POST" });
    resume.disabled = false;
    if (!response.ok) return alert((await response.json()).error);
    loadPanel();
  });
  panel.replaceChildren(
    el("h2", "", "What we are doing here"),
    doing,
    resume,
    links("chain", "Parents", context.parents),
    heading,
    el("span", "pill stage", ticket.stage),
    labels,
    actions,
    el("p", "body", ticket.body),
    links("blocked-by", "Blocked by", context.blockedBy),
    links("blocking", "Blocks", context.blocking),
    verification,
    comments,
    history,
  );
  if (typing) {
    field.focus();
    field.setSelectionRange(selectionStart, selectionEnd);
  }
}

async function loadPanel() {
  const response = await fetch("/api/sessions/" + encodeURIComponent(id) + "/context");
  const body = await response.json();
  if (!response.ok) return panel.replaceChildren(el("p", "error", body.error));
  project = body.session.project;
  drawPanel(body);
}

// Only a tracker change in the session's project (a poll, a stage move, a comment) or a hook of this session changes the panel.
function changesPanel(event) {
  return (event.type === "tickets-changed" && event.project === project) || (event.type === "session-changed" && event.session === id);
}

function listen() {
  const events = new WebSocket(location.origin.replace(/^http/, "ws") + "/api/events");
  events.onmessage = (message) => {
    if (changesPanel(JSON.parse(message.data))) loadPanel();
  };
  events.onclose = () => setTimeout(listen, 1000);
}

loadPanel();
listen();
</script>
</body>
</html>
`;
}
