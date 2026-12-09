const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const WEBHOOK = process.env.DISCORD_WEBHOOK || "";
const TOKEN = process.env.GITHUB_TOKEN || "";
const REPO = process.env.GITHUB_REPO || "Gequ4tro/patrulha-serve";
const BRANCH = process.env.GITHUB_BRANCH || "main";
const RANKS_URL =
  process.env.RANKS_URL ||
  "https://raw.githubusercontent.com/" + REPO + "/" + BRANCH + "/ranks.json";
const ROLE_PASS = {
  fundador: process.env.STAFF_FUNDADOR || "",
  dev: process.env.STAFF_DEV || "",
  mod: process.env.STAFF_MOD || "",
};
const MAX_PLAYERS = 20;
const TICK_MS = 100;
const SLOTS = ["head", "chest", "legs", "feet", "back", "face", "acc", "look"];
const NAME_RE = /^[\p{L}\p{N}_ -]{2,16}$/u;
const OFFICER_CATS = ["COI-S", "COSP-S"];

const players = new Map();
let nextId = 1;
let timerState = null; // { dir, base, at }

// ---------- patentes ----------
let rankData = { cats: {}, ranks: {}, players: new Map(), display: new Map() };
let persistBusy = false;
let persistDirty = false;
let persistErr = false;
let lastSaveAt = 0;

function loadRankData(obj) {
  if (!obj || typeof obj !== "object") return false;
  const d = {
    cats: obj.cats || {},
    ranks: obj.ranks || {},
    players: new Map(),
    display: new Map(),
  };
  const pl = obj.players || {};
  for (const k of Object.keys(pl)) {
    const low = k.trim().toLowerCase();
    d.players.set(low, String(pl[k]));
    d.display.set(low, k.trim());
  }
  rankData = d;
  return true;
}

function rankFor(name) {
  const key = rankData.players.get(name.toLowerCase());
  if (!key || !Object.prototype.hasOwnProperty.call(rankData.ranks, key)) return null;
  const r = rankData.ranks[key];
  const c = rankData.cats[r.cat] || {};
  const cut = (v) => String(v || "").slice(0, 40);
  return [cut(r.abbr), cut(r.name), cut(r.cat), cut(c.emoji), cut(r.color || c.color || "#ffffff")];
}

try {
  loadRankData(JSON.parse(fs.readFileSync(path.join(__dirname, "ranks.json"), "utf8")));
} catch (e) {
  console.log("ranks.json local:", e.message);
}

const GH_HEADERS = {
  Authorization: "Bearer " + TOKEN,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "patrulha-server",
};
const GH_URL = "https://api.github.com/repos/" + REPO + "/contents/ranks.json";

async function ghGet() {
  const r = await fetch(GH_URL + "?ref=" + BRANCH, { headers: GH_HEADERS, cache: "no-store" });
  if (!r.ok) throw new Error("GitHub GET " + r.status);
  return r.json();
}

async function ghPut() {
  const cur = await ghGet();
  const obj = { cats: rankData.cats, ranks: rankData.ranks, players: {} };
  for (const [low, key] of rankData.players) {
    obj.players[rankData.display.get(low) || low] = key;
  }
  const body = {
    message: "Patentes atualizadas pelo jogo",
    content: Buffer.from(JSON.stringify(obj, null, 2) + "\n").toString("base64"),
    sha: cur.sha,
    branch: BRANCH,
  };
  const r = await fetch(GH_URL, {
    method: "PUT",
    headers: Object.assign({ "Content-Type": "application/json" }, GH_HEADERS),
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("GitHub PUT " + r.status);
}

async function persistRanks() {
  if (!TOKEN) return false;
  persistDirty = true;
  if (persistBusy) return true;
  persistBusy = true;
  let ok = true;
  try {
    while (persistDirty) {
      persistDirty = false;
      await ghPut();
    }
    persistErr = false;
  } catch (e) {
    ok = false;
    persistErr = true;
    console.log("Falha ao salvar patentes:", e.message);
  }
  persistBusy = false;
  lastSaveAt = Date.now();
  return ok;
}

function rankListMsg() {
  const list = [];
  for (const [low, key] of rankData.players) {
    list.push([rankData.display.get(low) || low, key]);
  }
  return { t: "rlist", list: list };
}

function syncPlayerRanks() {
  for (const p of players.values()) {
    const rk = rankFor(p.name);
    if (JSON.stringify(rk) !== JSON.stringify(p.rk)) {
      p.rk = rk;
      broadcast({ t: "rk", id: p.id, rk: rk });
    }
  }
  const m = rankListMsg();
  for (const p of players.values()) {
    if (p.role) send(p.ws, m);
  }
}

async function refreshRanks() {
  if (persistBusy || Date.now() - lastSaveAt < 60000) return;
  if (persistErr) {
    persistRanks();
    return;
  }
  try {
    let obj;
    if (TOKEN) {
      const f = await ghGet();
      obj = JSON.parse(Buffer.from(f.content, "base64").toString("utf8"));
    } else {
      const res = await fetch(RANKS_URL + "?t=" + Date.now(), { cache: "no-store" });
      if (!res.ok) return;
      obj = await res.json();
    }
    if (!loadRankData(obj)) return;
    syncPlayerRanks();
  } catch (e) {}
}

// ---------- senhas da equipe ----------
function sha(s) {
  return crypto.createHash("sha256").update(String(s)).digest();
}

function roleFor(pass) {
  const h = sha(pass);
  for (const role of ["fundador", "dev", "mod"]) {
    const p = ROLE_PASS[role];
    if (p && crypto.timingSafeEqual(h, sha(p))) return role;
  }
  return null;
}

const ipFails = new Map();
const LOCK_MS = 15 * 60 * 1000;

function ipOf(req) {
  return String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "")
    .split(",")[0]
    .trim();
}

function ipLocked(ip) {
  const f = ipFails.get(ip);
  return !!f && f.n >= 8 && Date.now() - f.t < LOCK_MS;
}

function ipFail(ip) {
  const f = ipFails.get(ip) || { n: 0, t: 0 };
  if (Date.now() - f.t > LOCK_MS) f.n = 0;
  f.n++;
  f.t = Date.now();
  ipFails.set(ip, f);
}

// ---------- nicks permanentes ----------
const GH_NICKS = "https://api.github.com/repos/" + REPO + "/contents/nicks.json";
const nickMap = new Map(); // nick minúsculo -> { n: nick, t: hash do aparelho }
const tokMap = new Map();  // hash do aparelho -> nick minúsculo
let nicksReady = false;
let nickBusy = false;
let nickDirty = false;

function applyNicks(obj) {
  nickMap.clear();
  tokMap.clear();
  for (const k of Object.keys(obj || {})) {
    const v = obj[k];
    if (!v || typeof v.t !== "string") continue;
    nickMap.set(k, { n: String(v.n || k), t: v.t });
    tokMap.set(v.t, k);
  }
}

async function loadNicks() {
  try {
    let obj = {};
    if (TOKEN) {
      const r = await fetch(GH_NICKS + "?ref=" + BRANCH, { headers: GH_HEADERS, cache: "no-store" });
      if (r.status === 404) obj = {};
      else if (!r.ok) throw new Error("GET " + r.status);
      else {
        const f = await r.json();
        obj = JSON.parse(Buffer.from(f.content, "base64").toString("utf8"));
      }
    } else {
      try {
        obj = JSON.parse(fs.readFileSync(path.join(__dirname, "nicks.json"), "utf8"));
      } catch (e) {
        obj = {};
      }
    }
    applyNicks(obj);
    nicksReady = true;
  } catch (e) {
    console.log("Falha ao carregar nicks:", e.message);
    setTimeout(loadNicks, 10000);
  }
}

async function ghPutNicks() {
  let sha0;
  const g = await fetch(GH_NICKS + "?ref=" + BRANCH, { headers: GH_HEADERS, cache: "no-store" });
  if (g.ok) sha0 = (await g.json()).sha;
  else if (g.status !== 404) throw new Error("GET " + g.status);
  const obj = {};
  for (const [low, v] of nickMap) obj[low] = v;
  const body = {
    message: "Nicks atualizados",
    content: Buffer.from(JSON.stringify(obj, null, 2) + "\n").toString("base64"),
    branch: BRANCH,
  };
  if (sha0) body.sha = sha0;
  const r = await fetch(GH_NICKS, {
    method: "PUT",
    headers: Object.assign({ "Content-Type": "application/json" }, GH_HEADERS),
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error("PUT " + r.status);
}

async function persistNicks() {
  if (!TOKEN) return;
  nickDirty = true;
  if (nickBusy) return;
  nickBusy = true;
  try {
    while (nickDirty) {
      nickDirty = false;
      await ghPutNicks();
    }
  } catch (e) {
    console.log("Falha ao salvar nicks:", e.message);
    setTimeout(persistNicks, 15000);
  }
  nickBusy = false;
}

// ---------- avisos no Discord ----------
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

// ---------- servidor web ----------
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

function fail(ws, msg, code) {
  send(ws, { t: "err", m: msg, c: code || "" });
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

function handleStaff(ws, me, m) {
  if (m.t === "auth") {
    if (ipLocked(me.ip)) {
      return send(ws, { t: "auth", ok: false, m: "Muitas tentativas. Tente mais tarde." });
    }
    const pass = typeof m.pass === "string" && m.pass.length <= 64 ? m.pass : "";
    const role = pass ? roleFor(pass) : null;
    if (!role) {
      ipFail(me.ip);
      return send(ws, { t: "auth", ok: false, m: "Senha incorreta." });
    }
    ipFails.delete(me.ip);
    me.role = role;
    send(ws, { t: "auth", ok: true, role: role });
    send(ws, rankListMsg());
    alertDiscord("🔑 **" + me.name + "** entrou no painel da equipe (" + role + ")");
  } else if (m.t === "unauth") {
    me.role = null;
  } else if (m.t === "setrank") {
    const reply = (ok, text) => send(ws, { t: "rres", ok: ok, m: text });
    if (!me.role) return reply(false, "Sem permissão.");
    const nm = String(m.name || "").trim();
    const key = String(m.key || "");
    if (!NAME_RE.test(nm)) return reply(false, "Nome de jogador inválido.");
    const low = nm.toLowerCase();
    if (key === "") {
      if (!rankData.players.has(low)) return reply(false, "Esse jogador não tem patente.");
      rankData.players.delete(low);
      rankData.display.delete(low);
      reply(true, "Patente de " + nm + " removida.");
      alertDiscord("🎖️ **" + me.name + "** (" + me.role + ") removeu a patente de **" + nm + "**");
    } else {
      if (!Object.prototype.hasOwnProperty.call(rankData.ranks, key)) {
        return reply(false, "Patente inválida.");
      }
      const r = rankData.ranks[key];
      rankData.players.set(low, key);
      rankData.display.set(low, nm);
      reply(true, nm + " agora é " + r.name + ".");
      alertDiscord("🎖️ **" + me.name + "** (" + me.role + ") deu a patente **" + r.name + "** para **" + nm + "**");
    }
    persistRanks().then((ok) => {
      if (!ok) {
        reply(false, "Atenção: não consegui salvar no GitHub. A patente some se o servidor reiniciar.");
      }
    });
    syncPlayerRanks();
  }
}

function handleDonate(ws, me, m) {
  const reply = (ok, text) => send(ws, { t: "rres", ok: ok, m: text });
  if (me.role !== "fundador") return reply(false, "Apenas o Fundador pode doar.");
  const n = Math.trunc(Number(m.n));
  if (!Number.isFinite(n) || n < 1 || n > 1000000) return reply(false, "Valor inválido (1 a 1.000.000).");
  const tg = findPlayer(m.name);
  if (!tg) return reply(false, "Esse jogador não está online.");
  send(tg.ws, { t: "money", n: n, from: me.name });
  reply(true, "R$ " + n + " enviados para " + tg.name + ".");
  alertDiscord("💰 **" + me.name + "** doou R$ " + n + " para **" + tg.name + "**");
}


function handleChat(me, m) {
  const now = Date.now();
  if (now - (me.lastChat || 0) < 700) return;
  me.lastChat = now;
  const text = String(m.m || "").replace(/[\r\n]+/g, " ").trim().slice(0, 100);
  if (!text) return;
  broadcast({ t: "chat", id: me.id, name: me.name, rk: me.rk, m: text }, me.id);
}

// ---------- comandos dos oficiais ----------
function isOfficer(p) {
  return !!p.rk && OFFICER_CATS.includes(p.rk[2]);
}

function findPlayer(name) {
  const low = String(name || "").trim().toLowerCase();
  if (!low) return null;
  for (const p of players.values()) {
    if (p.name.toLowerCase() === low) return p;
  }
  return null;
}

function cleanTag(s) {
  return String(s || "")
    .replace(/[^\p{L}\p{N}_ \[\]().!-]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
}

function timerMsg() {
  if (!timerState) return { t: "timer", on: false };
  const el = (Date.now() - timerState.at) / 1000;
  const raw = timerState.base + timerState.dir * el;
  if (timerState.dir < 0 && raw < -8) {
    timerState = null;
    return { t: "timer", on: false };
  }
  const sec = timerState.dir < 0 ? Math.max(0, raw) : raw;
  return { t: "timer", on: true, dir: timerState.dir, sec: Math.round(sec * 10) / 10 };
}

function handleDied(me) {
  if (me.tag) {
    me.tag = "";
    broadcast({ t: "tag", id: me.id, tag: "" });
  }
}

// ---------- caiaque ----------
function cleanKy(s) {
  if (!Array.isArray(s) || s.length !== 4) return null;
  const n = s.map(Number);
  if (n.some((v) => !Number.isFinite(v))) return null;
  if (Math.abs(n[0]) > 2000 || Math.abs(n[2]) > 2000) return null;
  if (n[1] < -100 || n[1] > 500) return null;
  return n;
}

function freePassenger(owner) {
  if (owner.kp >= 0) {
    const pas = players.get(owner.kp);
    if (pas) pas.ride = -1;
    owner.kp = -1;
    broadcast({ t: "kp", o: owner.id, p: -1 });
  }
}

function leaveRide(me) {
  if (me.ride >= 0) {
    const ow = players.get(me.ride);
    me.ride = -1;
    if (ow && ow.kp === me.id) {
      ow.kp = -1;
      broadcast({ t: "kp", o: ow.id, p: -1 });
    }
  }
}

function handleKayak(me, m) {
  const now = Date.now();
  if (now - (me.lastKy || 0) < 40) return;
  me.lastKy = now;
  if (m.s === null) {
    if (me.ky) {
      me.ky = null;
      freePassenger(me);
      broadcast({ t: "ky", id: me.id, s: null }, me.id);
    }
    return;
  }
  const s = cleanKy(m.s);
  if (!s) return;
  me.ky = s;
  broadcast({ t: "ky", id: me.id, s: s }, me.id);
}

function handleSeat(ws, me, m) {
  const ow = players.get(Number(m.o));
  if (!ow || ow.id === me.id || !ow.ky) return send(ws, { t: "kno" });
  if (ow.kp >= 0 && ow.kp !== me.id) return send(ws, { t: "kno" });
  leaveRide(me);
  ow.kp = me.id;
  me.ride = ow.id;
  broadcast({ t: "kp", o: ow.id, p: me.id });
  send(ws, { t: "kok", o: ow.id });
}

function handleOfficer(ws, me, m) {
  const reply = (ok, text) => send(ws, { t: "ores", ok: ok, m: text });
  if (!isOfficer(me)) return reply(false, "Apenas Inspetor para cima.");
  const now = Date.now();
  if (now - (me.lastOff || 0) < 250) return;
  me.lastOff = now;
  const cmd = String(m.cmd || "");

  if (cmd === "ann") {
    const text = String(m.m || "").replace(/[\r\n]+/g, " ").trim().slice(0, 160);
    if (!text) return reply(false, "Digite o aviso.");
    broadcast({ t: "ann", name: me.name, rk: me.rk, m: text });
    alertDiscord("📢 **" + me.name + "** enviou um aviso: " + text);
    return reply(true, "Aviso enviado.");
  }

  if (cmd === "timer") {
    const dir = m.dir === 1 ? 1 : -1;
    const sec = Math.floor(Number(m.sec));
    if (dir < 0) {
      if (!Number.isFinite(sec) || sec < 1 || sec > 86400) {
        return reply(false, "Tempo inválido.");
      }
    }
    timerState = { dir: dir, base: dir < 0 ? sec : 0, at: now };
    broadcast(timerMsg());
    return reply(true, dir < 0 ? "Cronômetro regressivo iniciado." : "Cronômetro iniciado.");
  }

  if (cmd === "tstop") {
    timerState = null;
    broadcast({ t: "timer", on: false });
    return reply(true, "Cronômetro parado.");
  }

  const tg = findPlayer(m.name);
  if (!tg) return reply(false, "Esse jogador não está online.");

  if (cmd === "pts") {
    if (m.zero === true) {
      tg.pts = 0;
    } else {
      const n = Math.trunc(Number(m.n));
      if (!Number.isFinite(n) || n === 0) return reply(false, "Quantidade inválida.");
      tg.pts = Math.max(0, Math.min(999999, tg.pts + n));
    }
    broadcast({ t: "pts", id: tg.id, n: tg.pts });
    return reply(true, tg.name + " agora tem " + tg.pts + " pontos.");
  }

  if (cmd === "tag") {
    tg.tag = cleanTag(m.tag);
    broadcast({ t: "tag", id: tg.id, tag: tg.tag });
    return reply(true, tg.tag ? "Nome temporário colocado em " + tg.name + "." : "Nome temporário removido de " + tg.name + ".");
  }

  if (cmd === "uni") {
    const key = String(m.key || "");
    if (!/^[a-z0-9_]{1,20}$/.test(key)) return reply(false, "Fardamento inválido.");
    send(tg.ws, { t: "uni", key: key });
    return reply(true, key === "reset" ? "Fardamento de " + tg.name + " restaurado." : "Fardamento aplicado em " + tg.name + ".");
  }

  if (cmd === "prot") {
    const on = m.on === true;
    tg.prot = on;
    send(tg.ws, { t: "prot", on: on });
    return reply(true, "Proteção " + (on ? "ativada" : "desativada") + " em " + tg.name + ".");
  }

  reply(false, "Comando desconhecido.");
}

wss.on("connection", (ws, req) => {
  const ip = ipOf(req);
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
      if (!NAME_RE.test(name)) {
        return fail(ws, "Nome inválido (2 a 16 letras ou números).");
      }
      if (players.size >= MAX_PLAYERS) return fail(ws, "Servidor cheio.");
      for (const p of players.values()) {
        if (p.name.toLowerCase() === name.toLowerCase()) {
          return fail(ws, "Já existe um jogador com esse nome.");
        }
      }
      const tokH = typeof m.tok === "string" && /^[a-f0-9]{32}$/.test(m.tok) ? sha(m.tok).toString("hex") : "";
      if (!tokH) return fail(ws, "Atualize o jogo para entrar.", "nick");
      if (!nicksReady) return fail(ws, "Servidor iniciando. Tente de novo em instantes.", "nick");
      const nlow = name.toLowerCase();
      const ownN = tokMap.get(tokH);
      const nOwner = nickMap.get(nlow);
      if (ownN && ownN !== nlow) {
        return fail(ws, "Seu nick é permanente: " + nickMap.get(ownN).n, "nick");
      }
      if (nOwner && nOwner.t !== tokH) {
        return fail(ws, "Esse nick já pertence a outro jogador.", "nick");
      }
      if (!nOwner) {
        nickMap.set(nlow, { n: name, t: tokH });
        tokMap.set(tokH, nlow);
        persistNicks();
      }
      me = {
        id: nextId++, ws, name, ip,
        outfit: cleanOutfit(m.outfit),
        rk: rankFor(name),
        role: null,
        tag: "", pts: 0, prot: false,
        ky: null, kp: -1, ride: -1,
        s: null, dirty: false, last: 0,
      };
      players.set(me.id, me);
      const others = [...players.values()]
        .filter((p) => p.id !== me.id)
        .map((p) => ({ id: p.id, name: p.name, outfit: p.outfit, rk: p.rk, tag: p.tag, pts: p.pts }));
      send(ws, { t: "welcome", id: me.id, rk: me.rk, players: others });
      if (timerState) send(ws, timerMsg());
            for (const p of players.values()) {
        if (p.id === me.id) continue;
        if (p.ky) send(ws, { t: "ky", id: p.id, s: p.ky });
        if (p.kp >= 0) send(ws, { t: "kp", o: p.id, p: p.kp });
      }
      broadcast({ t: "pj", id: me.id, name: me.name, outfit: me.outfit, rk: me.rk, tag: "", pts: 0 }, me.id);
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
    } else if (m.t === "chat") {
      handleChat(me, m);
    } else if (m.t === "ocmd") {
      handleOfficer(ws, me, m);
    } else if (m.t === "died") {
      handleDied(me);
          } else if (m.t === "ky") {
      handleKayak(me, m);
    } else if (m.t === "kseat") {
      handleSeat(ws, me, m);
    } else if (m.t === "kleave") {
      leaveRide(me);
    } else if (m.t === "donate") {
      handleDonate(ws, me, m);
    } else if (m.t === "auth" || m.t === "unauth" || m.t === "setrank") {
      handleStaff(ws, me, m);
    }
  });

  ws.on("close", () => {
    if (!me) return;
        leaveRide(me);
    freePassenger(me);
    players.delete(me.id);
    broadcast({ t: "pl", id: me.id });
    const tag = me.rk ? "[" + me.rk[0] + "] " : "";
    alertDiscord("🔴 " + tag + "**" + me.name + "** saiu (" + players.size + " online)");
  });
});

// ---------- posição de todos, 10 vezes por segundo ----------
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
loadNicks();

server.listen(PORT, () => console.log("Servidor na porta " + PORT));
