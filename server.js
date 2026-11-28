const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const WEBHOOK = process.env.DISCORD_WEBHOOK || "";
const RANKS_URL =
  process.env.RANKS_URL ||
  "https://raw.githubusercontent.com/Gequ4tro/patrulha-serve/main/ranks.json";
const MAX_PLAYERS = 20;
const TICK_MS = 100;
const SLOTS = ["head", "chest", "legs", "feet", "back", "face", "acc", "look"];

const players = new Map();
let nextId = 1;

// ---------- patentes (lidas do arquivo ranks.json) ----------
let rankData = { cats: {}, ranks: {}, players: new Map() };

function loadRankData(obj) {
  if (!obj || typeof obj !== "object") return false;
  const d = { cats: obj.cats || {}, ranks: obj.ranks || {}, players: new Map() };
  const pl = obj.players || {};
  for (const k of Object.keys(pl)) {
    d.players.set(k.trim().toLowerCase(), String(pl[k]));
  }
  rankData = d;
  return true;
}

function rankFor(name) {
  const key = rankData.players.get(name.toLowerCase());
  const r = key ? rankData.ranks[key] : null;
  if (!r) return null;
  const c = rankData.cats[r.cat] || {};
  const cut = (v) => String(v || "").slice(0, 40);
  return [cut(r.abbr), cut(r.name), cut(r.cat), cut(c.emoji), cut(r.color || c.color || "#ffffff")];
}

try {
  loadRankData(JSON.parse(fs.readFileSync(path.join(__dirname, "ranks.json"), "utf8")));
} catch (e) {
  console.log("ranks.json local:", e.message);
}

async function refreshRanks() {
  try {
    const res = await fetch(RANKS_URL + "?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) return;
    const obj = await res.json();
    if (!loadRankData(obj)) return;
    for (const p of players.values()) {
      const rk = rankFor(p.name);
      if (JSON.stringify(rk) !== JSON.stringify(p.rk)) {
        p.rk = rk;
        broadcast({ t: "rk", id: p.id, rk: rk });
      }
    }
  } catch (e) {}
}

// ---------- avisos no Discord (fila para não passar do limite) ----------
const queue = [];
function alertDiscord(text) {
  if (WEBHOOK && queue.length < 50) queue.push(text);
}
setInterval(() => {
  const msg = queue.shift();
  if (!msg) return;
  fetch(WEBHOOK, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: msg, allowed_mentions: { parse: [] } }),
  }).catch(() => {});
}, 1500);

// ---------- servidor web (a página /ping mantém o Render acordado) ----------
const server = http.createServer((req, res) => {
  if (req.url === "/ping" || req.url === "/") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("ok " + players.size);
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server, maxPayload: 4096 });

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(obj, exceptId) {
  const s = JSON.stringify(obj);
  for (const p of players.values()) {
    if (p.id !== exceptId && p.ws.readyState === 1) p.ws.send(s);
  }
}

function fail(ws, msg) {
  send(ws, { t: "err", m: msg });
  ws.close();
}

function cleanOutfit(o) {
  const out = {};
  for (const k of SLOTS) {
    const v = o && typeof o[k] === "string" ? o[k] : "padrao";
    out[k] = v.length <= 40 && /^[a-z0-9_]+$/.test(v) ? v : "padrao";
  }
  return out;
}

function cleanState(s) {
  if (!Array.isArray(s) || s.length !== 6) return null;
  const n = s.map(Number);
  if (n.some((v) => !Number.isFinite(v))) return null;
  if (Math.abs(n[0]) > 2000 || Math.abs(n[2]) > 2000) return null;
  if (n[1] < -100 || n[1] > 500) return null;
  n[5] = n[5] | 0;
  return n;
}

wss.on("connection", (ws) => {
  let me = null;
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("error", () => {});
  setTimeout(() => { if (!me) ws.close(); }, 10000);

  ws.on("message", (data) => {
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (!m || typeof m.t !== "string") return;

    if (!me) {
      if (m.t !== "join") return;
      const name = String(m.name || "").trim();
      if (!/^[\p{L}\p{N}_ -]{2,16}$/u.test(name)) {
        return fail(ws, "Nome inválido (2 a 16 letras ou números).");
      }
      if (players.size >= MAX_PLAYERS) return fail(ws, "Servidor cheio.");
      for (const p of players.values()) {
        if (p.name.toLowerCase() === name.toLowerCase()) {
          return fail(ws, "Já existe um jogador com esse nome.");
        }
      }
      me = {
        id: nextId++, ws, name,
        outfit: cleanOutfit(m.outfit),
        rk: rankFor(name),
        s: null, dirty: false, last: 0,
      };
      players.set(me.id, me);
      const others = [...players.values()]
        .filter((p) => p.id !== me.id)
        .map((p) => ({ id: p.id, name: p.name, outfit: p.outfit, rk: p.rk }));
      send(ws, { t: "welcome", id: me.id, rk: me.rk, players: others });
      broadcast({ t: "pj", id: me.id, name: me.name, outfit: me.outfit, rk: me.rk }, me.id);
      const tag = me.rk ? "[" + me.rk[0] + "] " : "";
      alertDiscord("🟢 " + tag + "**" + me.name + "** entrou (" + players.size + " online)");
      return;
    }

    if (m.t === "st") {
      const now = Date.now();
      if (now - me.last < 40) return;
      me.last = now;
      const s = cleanState(m.s);
      if (s) { me.s = s; me.dirty = true; }
    } else if (m.t === "of") {
      me.outfit = cleanOutfit(m.o);
      broadcast({ t: "of", id: me.id, o: me.outfit }, me.id);
    }
  });

  ws.on("close", () => {
    if (!me) return;
    players.delete(me.id);
    broadcast({ t: "pl", id: me.id });
    const tag = me.rk ? "[" + me.rk[0] + "] " : "";
    alertDiscord("🔴 " + tag + "**" + me.name + "** saiu (" + players.size + " online)");
  });
});

// ---------- envia a posição de todos, 10 vezes por segundo ----------
setInterval(() => {
  const dirty = [...players.values()].filter((p) => p.dirty && p.s);
  if (dirty.length === 0) return;
  for (const p of players.values()) {
    const list = [];
    for (const q of dirty) if (q.id !== p.id) list.push([q.id, ...q.s]);
    if (list.length) send(p.ws, { t: "snap", p: list });
  }
  for (const q of dirty) q.dirty = false;
}, TICK_MS);

// ---------- derruba conexões mortas ----------
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

setInterval(refreshRanks, 120000);
refreshRanks();

server.listen(PORT, () => console.log("Servidor na porta " + PORT));
