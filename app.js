"use strict";
const $ = (id) => document.getElementById(id);
const EMOJI = ["👍", "❤️", "😂", "😮", "😢", "👎"];
const FAILED = new Set([8, 9, 13, 17, 18, 19, 21, 22, 24, 25, 26, 27]);
const STATES = {
  starting: "Starting up and getting your chats…",
  reconnecting: "Lost the connection to Google. Trying again. New texts won't show up until it's back.",
  phone_offline: "Your phone isn't answering. Check that it's on and online.",
  needs_auth: "Google signed the server out, so new texts aren't coming in. Run gmcli auth on the server.",
  no_gmcli: "The server can't find gmcli. Install it, then restart the server.",
  server: "Can't reach your server. Trying again.",
};

// ---------- small helpers

// Message text is only ever set as text, never as HTML, so a text can't run code here.
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (k === "class") node.className = v;
    else if (k.includes("-")) node.setAttribute(k, v);
    else node[k] = v;
  }
  node.append(...kids.filter((k) => k != null && k !== false));
  return node;
}
// Private windows and blocked storage throw here, so fall back to memory.
const mem = {};
const store = {
  get(k) { try { return localStorage.getItem("msgs." + k); } catch { return mem[k] ?? null; } },
  set(k, v) { mem[k] = v; try { v == null ? localStorage.removeItem("msgs." + k) : localStorage.setItem("msgs." + k, v); } catch {} },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const dayKey = (ts) => new Date(ts).toDateString();
function dayName(ts, short) {
  const d = new Date(ts), today = new Date(), gap = Math.round((new Date(today.toDateString()) - new Date(d.toDateString())) / 864e5);
  if (gap === 0) return short ? clock(ts) : "Today";
  if (gap === 1) return "Yesterday";
  if (gap > 0 && gap < 7) return d.toLocaleDateString([], { weekday: short ? "short" : "long" });
  const year = d.getFullYear() === today.getFullYear() ? undefined : "numeric";
  return d.toLocaleDateString([], short ? { month: "short", day: "numeric", year } : { weekday: "long", month: "long", day: "numeric", year });
}
let toastTimer;
function toast(text) {
  $("toast").textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").textContent = ""), 4500);
}

// ---------- talking to the server

class ApiError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function serverApi(base, token) {
  const seg = encodeURIComponent;
  async function call(path, body, raw) {
    let res;
    try {
      res = await fetch(base + "/api/" + path, {
        method: body ? "POST" : "GET",
        headers: { ...(token && { Authorization: "Bearer " + token }), ...(body && { "Content-Type": "application/json" }) },
        body: body && JSON.stringify(body),
      });
    } catch { throw new ApiError("network", "Can't reach the server."); }
    if (res.ok) return raw ? res.blob() : res.json();
    const e = await res.json().catch(() => ({}));
    if (e.error === "signed_out" && token) signOut("You've been signed out. Sign in again.");
    throw new ApiError(e.error || "server", e.message || "The server had a problem.");
  }
  return {
    login: (password) => call("login", { password }),
    chats: async () => (await call("chats")).chats,
    messages: (id, { before, around } = {}) =>
      call(`chats/${seg(id)}/messages?` + new URLSearchParams({ ...(before && { before }), ...(around && { around }) })),
    search: async (q) => (await call("search?" + new URLSearchParams({ q }))).messages,
    changes: (since) => call("changes?since=" + since),
    send: (id, body) => call(`chats/${seg(id)}/send`, body),
    react: (mid, emoji, action) => call(`messages/${seg(mid)}/react`, { emoji, action }),
    read: (id, ts) => call(`chats/${seg(id)}/read`, { ts }),
    older: (id) => call(`chats/${seg(id)}/older`, {}),
    media: (mid) => call(`media/${seg(mid)}`, null, true),
    logout: () => call("logout", {}),
  };
}

// ---------- state

let api = null, run = 0;            // run goes up on sign-out, which stops old loops
let chats = [], filter = "all", hits = null, query = "";
let open = null;                    // the chat on screen
const outbox = [];                  // texts on their way: { key, chat, text, replyTo, ts, state, id }
const drafts = new Map();           // chat id -> { text, reply }
const blobs = new Map();            // message id -> promise of an object URL

const nameOf = (chat, id) => chat.people.find((p) => p.id === id)?.name || "Unknown";
const isMe = (chat, id) => chat.people.some((p) => p.me && p.id === id);

function kindOf(mime) {
  if (/^image\/(png|jpe?g|gif|webp|avif|bmp)$/i.test(mime)) return "photo";
  if (/^video\//i.test(mime)) return "video";
  if (/^audio\//i.test(mime)) return "audio";
  return "file";
}
function summary(m) {
  if (m.status === 23 || m.status === 117) return "Deleted message";
  if (m.text) return m.text.replace(/\s+/g, " ");
  if (m.media || m.mime) return { photo: "Photo", video: "Video", audio: "Audio", file: "File" }[kindOf(m.mime)];
  return m.status >= 200 ? "Chat updated" : "Message";
}

// ---------- chat list

function renderList() {
  const list = $("list"), top = list.scrollTop, kids = [], q = query.toLowerCase();
  let shown = chats.filter((c) => filter === "all" || (filter === "unread" ? c.unread || c.id === open?.id : c.group));
  if (q) shown = shown.filter((c) => (c.name + " " + c.people.filter((p) => !p.me).map((p) => p.name + " " + p.number).join(" ")).toLowerCase().includes(q));
  for (const c of shown) {
    const m = c.last;
    const who = !m || m.status >= 200 ? "" : m.mine ? "You: " : c.group ? nameOf(c, m.from).split(" ")[0] + ": " : "";
    const draft = c.id !== open?.id && drafts.get(c.id)?.text;
    kids.push(el("button", { type: "button", class: "item" + (c.unread ? " unread" : ""), "aria-current": String(c.id === open?.id), onclick: () => openChat(c.id) },
      el("b", {}, c.name), el("time", {}, dayName(c.ts, true)),
      el("span", {}, draft ? "Draft: " + draft : m ? who + summary(m) : ""),
      ...(c.unread ? [el("i", { class: "sr" }, "Unread")] : [])));
  }
  if (q && kids.length) kids.unshift(el("h3", {}, "Chats"));
  if (q) {
    kids.push(el("h3", {}, "Messages"));
    if (!hits) kids.push(el("p", {}, "Searching…"));
    else if (!hits.length) kids.push(el("p", {}, `No messages with “${query}”.`));
    for (const m of hits || []) {
      const c = chats.find((x) => x.id === m.chat);
      if (!c) continue;
      const at = Math.max(0, m.text.toLowerCase().indexOf(q)), from = Math.max(0, at - 18);
      const text = m.text;
      kids.push(el("button", { type: "button", class: "item", onclick: () => openChat(c.id, m.id) },
        el("b", {}, c.name), el("time", {}, dayName(m.ts, true)),
        el("span", {}, (from ? "…" : "") + text.slice(from, at), el("mark", {}, text.slice(at, at + q.length)), text.slice(at + q.length, at + 120))));
    }
  } else if (!kids.length) {
    kids.push(el("p", {}, { all: "No chats yet.", unread: "You're all caught up.", groups: "No group chats yet." }[filter]));
  }
  const focused = document.activeElement?.closest?.("#list") ? [...list.children].indexOf(document.activeElement) : -1;
  list.replaceChildren(...kids);
  list.scrollTop = top;
  if (focused >= 0) list.children[focused]?.focus({ preventScroll: true });
  const n = chats.filter((c) => c.unread).length;
  document.title = n ? `(${n}) Msgs` : "Msgs";
}

let searchTimer;
function onSearch() {
  query = $("search").value.trim();
  hits = null;
  clearTimeout(searchTimer);
  renderList();
  if (!query) return;
  const q = query, mine = run;
  searchTimer = setTimeout(async () => {
    let found = [];
    try { found = await api.search(q); } catch (e) { toast(e.message); }
    if (q === query && mine === run) { hits = found; renderList(); }
  }, 200);
}

// ---------- one conversation

async function openChat(id, around) {
  if (open) saveDraft();
  const chat = chats.find((c) => c.id === id);
  if (!chat) return;
  const view = { id, chat, messages: [], more: false, quoted: {}, loaded: false };
  open = view;
  $("app").classList.add("reading");
  $("empty").hidden = true;
  $("chat").hidden = false;
  $("thread").replaceChildren(el("p", { class: "note" }, "Loading…"));
  renderHead();
  const draft = drafts.get(id);
  $("text").value = draft?.text || "";
  setReply(draft?.reply || null);
  sizeText();
  renderList();
  if (matchMedia("(hover: hover)").matches && !around) $("text").focus();
  try {
    const page = await api.messages(id, { around });
    if (open !== view) return;
    Object.assign(view, page, { loaded: true });
  } catch (e) {
    if (open === view) $("thread").replaceChildren(el("p", { class: "note" }, e.message + " "), el("button", { type: "button", onclick: () => openChat(id, around) }, "Try again"));
    return;
  }
  renderThread();
  around ? showMessage(around) : toBottom();
  markRead();
}
function closeChat() {
  saveDraft();
  open = null;
  $("app").classList.remove("reading");
  $("chat").hidden = true;
  $("empty").hidden = false;
  renderList();
}
function renderHead() {
  const c = open.chat, others = c.people.filter((p) => !p.me);
  $("title").textContent = c.name;
  $("subtitle").textContent = c.group ? others.map((p) => p.name).join(", ") : others[0]?.number !== c.name ? others[0]?.number || "" : "";
}
const box = $("scroll");
const atBottom = () => box.scrollHeight - box.scrollTop - box.clientHeight < 90;
const toBottom = () => { box.scrollTop = box.scrollHeight; };

async function markRead() {
  const v = open;
  if (!v?.loaded || !v.chat.unread || document.hidden || !atBottom()) return;
  v.chat.unread = false;
  renderList();
  try { await api.read(v.id, v.chat.ts); } catch {}
}

function linkify(text) {
  const out = [];
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"]+/gi)) {
    const url = m[0].replace(/[.,!?;:'")\]]+$/, "");
    out.push(text.slice(at, m.index), el("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, url));
    at = m.index + url.length;
  }
  out.push(text.slice(at));
  return out;
}
const codeIn = (text) => (/\b(code|otp|passcode|verification|pin)\b/i.test(text) ? text.match(/(?<![\d-])\d{4,8}(?![\d-])/)?.[0] : null);
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast("Copied"); } catch { toast("Your browser blocked copying."); }
}

function renderThread() {
  const v = open, c = v.chat, kids = [];
  const stick = atBottom(), fromEnd = box.scrollHeight - box.scrollTop;
  const active = document.activeElement?.closest?.(".msg")?.dataset.id;
  const picked = document.querySelector(".msg.open")?.dataset.id;
  const pics = new Map([...document.querySelectorAll("#thread .media")].map((n) => [n.dataset.id, n]));
  const others = c.people.filter((p) => !p.me);
  const byId = new Map(v.messages.map((m) => [m.id, m]));

  if (v.loaded) kids.push(el("button", { type: "button", id: "older", class: "plain", disabled: !!v.busy, onclick: loadOlder }, v.busy ? "Loading…" : v.more ? "Show older messages" : api.demo ? "That's the start" : "Get older messages from phone"));
  const waiting = outbox.filter((o) => o.chat === v.id && !byId.has(o.id));
  const all = v.messages.concat(waiting.map((o) => ({ id: o.key, from: "", text: o.text, ts: o.ts, mine: true, reactions: [], replyTo: o.replyTo, out: o })));
  const lastMine = all.findLast((m) => m.mine && !m.out)?.id;
  let day, turn, prev;
  for (const m of all) {
    if (dayKey(m.ts) !== day) {
      day = dayKey(m.ts); turn = null;
      kids.push(el("h3", { class: "day" }, dayName(m.ts)));
    }
    if (m.status >= 200) {
      turn = null;
      if (m.text) kids.push(el("p", { class: "note" }, m.text));
      continue;
    }
    if (!turn || prev.mine !== m.mine || (!m.mine && prev.from !== m.from) || m.ts - prev.ts > 10 * 60e3) {
      const i = Math.max(0, others.findIndex((p) => p.id === m.from));
      turn = el("section", { class: "turn " + (m.mine ? "me" : "w" + (i % 6)) },
        el("h4", {}, m.mine ? "You" : nameOf(c, m.from), el("time", { dateTime: new Date(m.ts).toISOString(), title: new Date(m.ts).toLocaleString() }, clock(m.ts))));
      kids.push(turn);
    }
    prev = m;
    turn.append(messageNode(m, byId, pics, m.id === lastMine));
  }
  if (v.loaded && !all.length) kids.push(el("p", { class: "note" }, "No messages saved for this chat yet."));
  $("thread").replaceChildren(...kids);
  if (picked) nodeFor(picked)?.classList.add("open");
  if (active) nodeFor(active)?.querySelector("button")?.focus({ preventScroll: true });
  stick ? toBottom() : (box.scrollTop = box.scrollHeight - fromEnd);
}
const nodeFor = (id) => document.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);

function messageNode(m, byId, pics, lastMine) {
  const node = el("div", { class: "msg", "data-id": m.id });
  if (m.status === 23 || m.status === 117) {
    node.append(el("p", { class: "gone" }, "This message was deleted"));
    return node;
  }
  if (m.replyTo) {
    const q = byId.get(m.replyTo) || open.quoted[m.replyTo];
    node.append(el("button", { type: "button", class: "quote", disabled: !q, onclick: () => goTo(m.replyTo) },
      q ? `${q.mine ? "You" : nameOf(open.chat, q.from)}: ${summary(q)}` : "Reply to an older message"));
  }
  if (m.media) node.append(pics.get(m.id) || mediaNode(m));
  else if (m.mime && !m.text) node.append(el("p", { class: "gone" }, "Attachment not downloaded on your phone yet"));
  if (m.text) {
    const big = /^(\p{Extended_Pictographic}|\p{Emoji_Component}|\s){1,12}$/u.test(m.text) && !/\d/.test(m.text);
    node.append(el("p", { class: "body" + (big ? " big" : "") }, ...linkify(m.text)));
  } else if (!m.media && !m.mime) node.append(el("p", { class: "gone" }, "This kind of message can't be shown here"));

  if (m.reactions.length) {
    node.append(el("div", { class: "reacts" }, ...m.reactions.map((r) => {
      const mine = r.by.some((id) => isMe(open.chat, id));
      const who = r.by.map((id) => (isMe(open.chat, id) ? "You" : nameOf(open.chat, id))).join(", ");
      return el("button", { type: "button", class: mine ? "mine" : "", title: who, "aria-label": `${r.emoji} from ${who}`, "aria-pressed": String(mine), onclick: () => react(m, r.emoji) },
        r.emoji + (r.by.length > 1 ? " " + r.by.length : ""));
    })));
  }
  if (m.out) { node.append(outState(m.out)); return node; }
  if (m.mine && FAILED.has(m.status)) node.append(el("p", { class: "state error" }, "Didn't go through"));
  else if (lastMine) {
    const s = { 1: "Sent", 2: "Delivered", 11: "Read", 16: "Scheduled" }[m.status] || (m.status >= 4 && m.status <= 20 ? "Sending" : "");
    if (s) node.append(el("p", { class: "state" }, s));
  }
  const code = !m.mine && codeIn(m.text);
  node.append(el("div", { class: "tools" },
    ...EMOJI.map((e) => el("button", { type: "button", class: "pick", "aria-label": "React with " + e, onclick: () => react(m, e) }, e)),
    el("button", { type: "button", onclick: () => { setReply({ id: m.id, label: `${m.mine ? "yourself" : nameOf(open.chat, m.from)}: ${summary(m)}` }); $("text").focus(); } }, "Reply"),
    m.text && el("button", { type: "button", onclick: () => copy(code || m.text) }, code ? "Copy code" : "Copy")));
  return node;
}

function mediaNode(m) {
  const wrap = el("div", { class: "media", "data-id": m.id }), kind = kindOf(m.mime);
  const load = async () => {
    wrap.replaceChildren(el("p", { class: "note" }, `Getting ${kind} from your phone…`));
    try {
      if (!blobs.has(m.id)) blobs.set(m.id, api.media(m.id).then((b) => URL.createObjectURL(new Blob([b], { type: kind === "file" ? "application/octet-stream" : m.mime }))));
      const url = await blobs.get(m.id), stick = atBottom();
      const settle = () => stick && toBottom();
      if (kind === "photo") wrap.replaceChildren(el("img", { alt: "Photo", onload: settle, src: url }));
      else if (kind === "video") wrap.replaceChildren(el("video", { controls: true, onloadedmetadata: settle, src: url }));
      else if (kind === "audio") wrap.replaceChildren(el("audio", { controls: true, src: url }));
      else wrap.replaceChildren(el("a", { href: url, download: "attachment" }, "Save file"));
    } catch (e) {
      blobs.delete(m.id);
      wrap.replaceChildren(el("button", { type: "button", onclick: load }, `Couldn't get the ${kind}. Try again`));
    }
  };
  // Each download briefly interrupts live sync, so it waits for a tap.
  wrap.append(el("button", { type: "button", onclick: load }, `Show ${kind}`));
  return wrap;
}

async function goTo(id) {
  if (!nodeFor(id)) {
    const v = open;
    try {
      const page = await api.messages(v.id, { around: id });
      if (open !== v) return;
      Object.assign(v, page);
      renderThread();
    } catch (e) { return toast(e.message); }
  }
  showMessage(id);
}
function showMessage(id) {
  const n = nodeFor(id);
  if (!n) return;
  n.scrollIntoView({ block: "center" });
  n.classList.remove("found"); void n.offsetWidth; n.classList.add("found");
}

async function loadOlder() {
  const v = open;
  if (v.busy) return;
  v.busy = true; renderThread();
  try {
    if (!v.more) await api.older(v.id);
    const first = v.messages[0];
    const page = await api.messages(v.id, first ? { before: first.ts + ":" + first.id } : {});
    if (open !== v) return;
    if (!page.messages.length && !api.demo) toast("Your phone didn't have anything older to give.");
    const have = new Set(v.messages.map((m) => m.id));
    v.messages = page.messages.filter((m) => !have.has(m.id)).concat(v.messages);
    v.more = page.more;
    Object.assign(v.quoted, page.quoted);
  } catch (e) { toast(e.message); }
  finally { v.busy = false; if (open === v) renderThread(); }
}

// Pull in new messages without losing older pages that are already loaded.
async function refreshOpen() {
  const v = open;
  if (!v?.loaded) return;
  const page = await api.messages(v.id);
  if (open !== v) return;
  const start = page.messages[0], fresh = new Set(page.messages.map((m) => m.id));
  // If more than a page arrived at once there would be a hole, so start over from the new page.
  const joins = !page.more || v.messages.some((m) => fresh.has(m.id));
  if (joins) {
    v.messages = v.messages.filter((m) => !fresh.has(m.id) && start && m.ts <= start.ts).concat(page.messages);
    if (v.messages[0]?.id === start?.id) v.more = page.more;
  } else Object.assign(v, { messages: page.messages, more: page.more });
  Object.assign(v.quoted, page.quoted);
  for (let i = outbox.length; i--;) if (fresh.has(outbox[i].id)) outbox.splice(i, 1);
  renderHead(); renderThread(); markRead();
}

// ---------- writing

function sizeText() {
  const t = $("text");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight + 2, 180) + "px";
  $("send").disabled = !t.value.trim();
}
let reply = null;
function setReply(r) {
  reply = r;
  $("replying").hidden = !r;
  $("replying-text").textContent = r ? "Replying to " + r.label : "";
}
function saveDraft() {
  if (!open) return;
  const text = $("text").value;
  text.trim() || reply ? drafts.set(open.id, { text, reply }) : drafts.delete(open.id);
}
function outState(o) {
  if (o.state === "sending") return el("p", { class: "state" }, "Sending…");
  const drop = () => { outbox.splice(outbox.indexOf(o), 1); renderThread(); };
  const edit = () => { $("text").value = o.text; sizeText(); drop(); $("text").focus(); };
  if (o.state === "failed") return el("p", { class: "state error" }, "Not sent.", el("button", { type: "button", onclick: () => { drop(); deliver(o.chat, o.text, o.replyTo); } }, "Try again"), el("button", { type: "button", onclick: edit }, "Edit"));
  return el("p", { class: "state error" }, "Might have sent. Check your phone before sending it again.", el("button", { type: "button", onclick: drop }, "Dismiss"));
}
async function deliver(chat, text, replyTo) {
  const key = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const o = { key, chat, text, replyTo, ts: Date.now(), state: "sending", id: null };
  outbox.push(o);
  if (open?.id === chat) { renderThread(); toBottom(); }
  try {
    o.id = (await api.send(chat, { text, replyTo, key })).id;
    if (open?.id === chat) await refreshOpen().catch(() => {});
    if (o.id && outbox.includes(o) && open?.id !== chat) outbox.splice(outbox.indexOf(o), 1);
  } catch (e) {
    // Only offer a retry when we know it never left. Otherwise someone could get it twice.
    o.state = ["failed", "offline", "bad_request", "signed_out", "not_found"].includes(e.code) ? "failed" : "unsure";
    if (open?.id === chat) renderThread(); else toast("A text to " + (chats.find((c) => c.id === chat)?.name || "someone") + " may not have sent.");
  }
}
function submit() {
  const text = $("text").value.trim();
  if (!text || !open) return;
  const replyTo = reply?.id || null;
  $("text").value = ""; setReply(null); sizeText(); drafts.delete(open.id);
  deliver(open.id, text, replyTo);
}
async function react(m, emoji) {
  const mine = m.reactions.find((r) => r.by.some((id) => isMe(open.chat, id)));
  const action = !mine ? "add" : mine.emoji === emoji ? "remove" : "switch";
  document.querySelector(".msg.open")?.classList.remove("open");
  if (!api.demo) toast(action === "remove" ? "Removing reaction…" : "Reacting…");
  try { await api.react(m.id, emoji, action); $("toast").textContent = ""; await refreshOpen(); }
  catch (e) { toast(e.code === "unsure" ? "Not sure that reaction went through." : "Couldn't react: " + e.message); }
}

// ---------- staying up to date

function banner(state) {
  $("banner").hidden = !STATES[state];
  $("banner").textContent = STATES[state] || "";
}
function notifyNew(old) {
  if (!old.length || !("Notification" in window) || Notification.permission !== "granted" || store.get("notify") !== "on") return;
  const before = new Map(old.map((c) => [c.id, c.last?.id]));
  for (const c of chats) {
    if (!c.unread || !c.last || c.last.mine || before.get(c.id) === c.last.id) continue;
    if (!document.hidden && open?.id === c.id) continue;
    const n = new Notification(c.name, { body: (c.group ? nameOf(c, c.last.from) + ": " : "") + summary(c.last), tag: c.id });
    n.onclick = () => { window.focus(); openChat(c.id); n.close(); };
  }
}
async function refreshChats() {
  const old = chats;
  chats = await api.chats();
  if (open) open.chat = chats.find((c) => c.id === open.id) || open.chat;
  notifyNew(old);
  renderList();
}
async function follow() {
  const mine = run;
  let since = 0, wait = 1000;
  while (mine === run) {
    try {
      const news = await api.changes(since);
      if (mine !== run) return;
      banner(news.state);
      if (news.version !== since) {
        await refreshChats().catch((e) => { if (e.code !== "no_archive") throw e; });
        await refreshOpen();
        since = news.version;
      }
      wait = 1000;
    } catch (e) {
      if (mine !== run) return;
      banner("server");
      if (!(e instanceof ApiError)) console.error(e);
      await sleep(wait);
      wait = Math.min(wait * 2, 30000);
    }
  }
}

// ---------- signing in and out

function start(newApi) {
  api = newApi; run++;
  $("gate").hidden = true;
  $("app").hidden = false;
  $("logout").textContent = api.demo ? "Leave" : "Sign out";
  $("list").replaceChildren(el("p", {}, "Loading chats…"));
  renderNotify();
  follow();
}
function signOut(why) {
  run++; api = null; chats = []; open = null; hits = null; query = "";
  outbox.length = 0; drafts.clear();
  for (const b of blobs.values()) b.then(URL.revokeObjectURL, () => {});
  blobs.clear();
  store.set("token", null);
  document.title = "Msgs";
  $("search").value = ""; $("text").value = ""; setReply(null);
  $("thread").replaceChildren(); $("list").replaceChildren();
  $("app").classList.remove("reading");
  $("chat").hidden = true; $("empty").hidden = false; $("banner").hidden = true;
  $("app").hidden = true;
  gate(why);
}
function gate(why) {
  $("gate").hidden = false;
  $("gate-note").textContent = why || "Sign in to your server to see your texts.";
  $("server").value = store.get("server") || "";
}
function cleanServer(text) {
  const u = new URL(text);
  const local = ["localhost", "127.0.0.1"].includes(u.hostname);
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) throw new Error();
  return u.origin;
}
$("login").onsubmit = async (e) => {
  e.preventDefault();
  $("gate-error").textContent = "";
  let base = "";
  if ($("server").value.trim()) {
    try { base = cleanServer($("server").value.trim()); }
    catch { $("gate-error").textContent = "The server address has to start with https://"; return; }
  }
  const btn = e.submitter || $("login").querySelector(".primary");
  btn.disabled = true;
  try {
    const { token } = await serverApi(base).login($("password").value);
    if (!token) throw new ApiError("network", "");
    $("password").value = "";
    store.set("server", base || null); store.set("token", token);
    start(serverApi(base, token));
  } catch (err) {
    $("gate-error").textContent = ["wrong_password", "slow_down"].includes(err.code) ? err.message
      : "Couldn't reach a Msgs server " + (base ? "at that address. Check that it's running and that it allows this site." : "here. Enter your server's address above.");
  }
  btn.disabled = false;
};
$("try").onclick = () => start(demoApi());
$("logout").onclick = () => { api.logout().catch(() => {}); signOut(); };

function renderNotify() {
  const b = $("notify");
  b.hidden = !("Notification" in window) || !!api?.demo;
  b.textContent = b.hidden || Notification.permission !== "granted" || store.get("notify") !== "on" ? "Turn on notifications" : "Turn off notifications";
}
$("notify").onclick = async () => {
  if (Notification.permission === "granted" && store.get("notify") === "on") store.set("notify", "off");
  else if ((await Notification.requestPermission()) === "granted") store.set("notify", "on");
  else toast("Your browser is blocking notifications for this site.");
  renderNotify();
};

// ---------- controls

$("search").oninput = onSearch;
$("filters").onclick = (e) => {
  const b = e.target.closest("[data-filter]");
  if (!b) return;
  filter = b.dataset.filter;
  for (const x of $("filters").children) x.setAttribute("aria-pressed", String(x === b));
  renderList();
};
$("back").onclick = closeChat;
$("reply-cancel").onclick = () => { setReply(null); $("text").focus(); };
$("text").oninput = sizeText;
$("text").onkeydown = (e) => {
  // On a touch keyboard Enter should make a new line, since there's a Send button right there.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(hover: hover)").matches) { e.preventDefault(); submit(); }
};
$("compose").onsubmit = (e) => { e.preventDefault(); submit(); };
box.onscroll = () => { $("jump").hidden = atBottom(); markRead(); };
$("jump").onclick = toBottom;
$("thread").onclick = (e) => {
  if (e.target.closest("a, button, video, audio")) return;
  const m = e.target.closest(".msg"), was = document.querySelector(".msg.open");
  was?.classList.remove("open");
  if (m && m !== was && !getSelection().toString() && !matchMedia("(hover: hover)").matches) { m.classList.add("open"); m.scrollIntoView({ block: "nearest" }); }
};
document.onkeydown = (e) => {
  if ($("app").hidden) return;
  const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName);
  if ((e.key === "k" && (e.ctrlKey || e.metaKey)) || (e.key === "/" && !typing)) { e.preventDefault(); $("search").focus(); $("search").select(); }
  else if (e.key === "Escape") {
    if (document.activeElement === $("search")) { $("search").value = ""; onSearch(); $("search").blur(); }
    else if (reply) setReply(null);
  }
};
document.addEventListener("visibilitychange", markRead);

const token = store.get("token");
token ? start(serverApi(store.get("server") || "", token)) : gate();
