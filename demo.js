"use strict";
// Made-up chats so you can see the site without a server. Nothing here is real,
// nothing gets sent, and it all resets on reload. Delete this file, its <script>
// tag and the "Look around" button when you don't need it.
window.demoApi = () => {
  const now = Date.now(), MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
  const me = { id: "me", me: true, name: "You", number: "" };
  const person = (id, name, n) => ({ id, me: false, name, number: `(555) 555-01${n}` });
  const rowan = person("rowan", "Rowan", 11), ines = person("ines", "Ines", 12), theo = person("theo", "Theo", 13);
  const priya = person("priya", "Grandma", 14), bank = person("bank", "72000", 15);
  let n = 0, version = 1, waiting = [];
  const msg = (from, text, ago, more = {}) => ({ id: "d" + ++n, from, text, ts: now - ago, mine: from === "me",
    status: from === "me" ? 11 : 100, media: false, mime: "", reactions: [], replyTo: null, ...more });
  const chats = [
    { id: "c1", name: "Ski trip", group: true, pinned: true, unread: true, people: [me, rowan, ines, theo], messages: [
      msg("ines", "ok who has a car that fits four people AND skis", 26 * HOUR),
      msg("theo", "define fits", 25.9 * HOUR, { reactions: [{ emoji: "😂", by: ["ines", "me"] }] }),
      msg("me", "Mine does if someone holds a ski the whole way", 25.8 * HOUR, { status: 1 }),
      msg("rowan", "I volunteer Theo", 25.7 * HOUR),
      msg("ines", "Lift tickets are cheaper if we buy by Sunday", 3 * HOUR),
      msg("ines", "https://example.com/tickets", 3 * HOUR - 20e3),
      msg("rowan", "Leaving at 7 still good?", 24 * MIN),
      msg("theo", "7 as in morning??", 22 * MIN, { reactions: [{ emoji: "💀", by: ["rowan"] }] }) ] },
    { id: "c2", name: "Rowan", group: false, pinned: false, unread: false, people: [me, rowan], messages: [
      msg("rowan", "did you finish the thing", 5 * HOUR),
      msg("me", "Define finish", 4.9 * HOUR),
      msg("rowan", "so no", 4.8 * HOUR),
      msg("me", "It'll be done tonight", 4.7 * HOUR, { status: 2 }) ] },
    { id: "c3", name: "Grandma", group: false, pinned: false, unread: true, people: [me, priya], messages: [
      msg("me", "What time should we come over tomorrow?", 7 * HOUR),
      msg("priya", "Noon. Bring the big bowl back please.", 6 * HOUR) ] },
    { id: "c4", name: "72000", group: false, pinned: false, unread: false, people: [me, bank], messages: [
      msg("bank", "Your verification code is 408213. Don't share it with anyone.", 2 * DAY) ] },
    { id: "c5", name: "Theo", group: false, pinned: false, unread: false, people: [me, theo], messages: [
      msg("theo", "👍", 6 * DAY),
      msg("me", "Practice got moved to Thursday", 6 * DAY - HOUR, { status: 1 }) ] },
  ];
  chats[0].messages[7].replyTo = chats[0].messages[6].id;
  const copy = (x) => JSON.parse(JSON.stringify(x));
  const find = (id) => chats.find((c) => c.id === id);
  const tag = (c, m) => ({ ...m, chat: c.id });
  const bump = () => { version++; waiting.splice(0).forEach((f) => f()); };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    demo: true,
    async chats() {
      return copy(chats.map(({ messages, ...c }) => ({ ...c, last: tag(c, messages.at(-1)), ts: messages.at(-1).ts }))
        .sort((a, b) => b.pinned - a.pinned || b.ts - a.ts));
    },
    async messages(id) { const c = find(id); return copy({ messages: c.messages.map((m) => tag(c, m)), more: false, quoted: {} }); },
    async search(q) {
      return copy(chats.flatMap((c) => c.messages.map((m) => tag(c, m)))
        .filter((m) => m.text.toLowerCase().includes(q.toLowerCase())).sort((a, b) => b.ts - a.ts));
    },
    async changes(since) {
      if (since === version) await new Promise((r) => waiting.push(r));
      return { version, state: "ok" };
    },
    async send(id, { text, replyTo }) {
      await wait(500);
      const m = msg("me", text, 0, { ts: Date.now(), status: 2, replyTo: replyTo || null });
      find(id).messages.push(m); bump();
      return { id: m.id };
    },
    async react(mid, emoji, action) {
      const m = chats.flatMap((c) => c.messages).find((x) => x.id === mid);
      for (const r of m.reactions) r.by = r.by.filter((p) => p !== "me");
      if (action !== "remove") {
        const r = m.reactions.find((x) => x.emoji === emoji);
        r ? r.by.push("me") : m.reactions.push({ emoji, by: ["me"] });
      }
      m.reactions = m.reactions.filter((r) => r.by.length); bump();
    },
    async read(id) { find(id).unread = false; bump(); },
    async older() {},
    async media() { throw new Error("No attachments here"); },
    async logout() {},
  };
};
