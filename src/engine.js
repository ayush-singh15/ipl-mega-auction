// IPL Mega Auction game engine. Runs inside the Cloudflare room (Durable Object),
// so no phone is the "host": the room keeps the auction, the clock and every wallet.
import { P } from "./players.js";

export const MAXT = 10;
const COLS = ["#ff6b78", "#5ab0ff", "#ffd166", "#45d39a", "#ff9a4d", "#b9a2ff", "#ff7cc0", "#2dd4bf", "#e6ecff", "#ffb347"];
const ORD = ["BAT", "AR", "WK", "BOWL"];
const JUMPS = [50, 100, 200, 500, 1000];
const AWAY_MS = 8000;   // a phone must be gone this long before the auction pauses for it
const GAP_MS = 1800;    // pause between "Sold" and the next player
const AUTO_MS = 1000;   // sell this soon after nobody else can bid
const inc = (b) => (b < 100 ? 5 : b < 200 ? 10 : b < 500 ? 20 : 25);
export const fmt = (l) => (l >= 100 ? "₹" + +(l / 100).toFixed(2) + " Cr" : "₹" + l + " L");
const clean = (s, n = 24) => String(s ?? "").replace(/[\u0000-\u001f<>]/g, "").replace(/\s+/g, " ").trim().slice(0, n);
const rid = () => crypto.getRandomValues(new Uint32Array(2)).join("").slice(0, 12);

export function newGame() {
  return {
    phase: "lobby", admin: null, players: {}, teams: [],
    cfg: { purse: 12000, max: 11, os: 99, t: 10, teams: 10, rtm: 1, pools: { A: true, L: true, R: true }, order: "shuffle" },
    q: [], pos: 0, round: 1, unsold: [], cur: null,
    pause: { admin: false, away: [], by: null },
    flash: null, flashSeq: 0, lastBid: null, bidSeq: 0, lotSeq: 0,
    nextAt: null, autoAt: null, botAt: null, say: "", res: null, chat: [], chatSeq: 0, log: [], react: null, reactSeq: 0, stars: {},
  };
}

export class Engine {
  // io: { now(), online(pid) -> bool, tell(pid, text) }
  constructor(g, io) { this.g = g; this.io = io; }
  get now() { return this.io.now(); }

  /* ---------- helpers ---------- */
  live() { return this.g.teams.map((t, k) => k).filter((k) => !this.g.teams[k].gone); }
  teamOf(pid) { const p = this.g.players[pid]; if (!p || p.team == null) return -1; const t = this.g.teams[p.team]; return t && !t.gone && t.owner === pid ? p.team : -1; }
  isAdmin(pid) { return pid && this.g.admin === pid; }
  osN(t) { return t.sq.filter((x) => P[x.i].os).length; }
  running() { return !this.g.pause.admin && this.g.pause.away.length === 0; }
  nextBid() { const c = this.g.cur; return c.lead == null ? P[c.i].b : c.bid + inc(c.bid); }
  room(k) { const t = this.g.teams[k], p = P[this.g.cur.i]; return !t.gone && t.sq.length < this.g.cfg.max && !(p.os && this.osN(t) >= this.g.cfg.os); }
  full() { return this.live().every((k) => this.g.teams[k].sq.length >= this.g.cfg.max); }
  whyNot(k, a) {
    const g = this.g, c = g.cur, t = g.teams[k], p = P[c.i];
    if (c.done) return "Gavel is down";
    if (!this.running()) return "Auction is paused";
    if (k === c.lead) return "You're leading";
    if (c.ps.includes(k)) return "You passed on this player";
    if (t.sq.length >= g.cfg.max) return "Squad full";
    if (p.os && this.osN(t) >= g.cfg.os) return "Overseas slots full";
    const reserve = Math.max(0, (g.cfg.max - t.sq.length - 1) * 20);
    if (t.purse < a) return `Not enough purse for ${fmt(a)}`;
    if (t.purse - a < reserve) return `Save ${fmt(reserve)} for remaining slots (max ${fmt(Math.max(0, t.purse - reserve))})`;
    return "";
  }

  /* ---------- connection ---------- */
  online(pid) {
    const p = this.g.players[pid];
    if (!p) return;
    p.awayAt = null; p.awayDone = false;
    const k = p.team;
    const i = this.g.pause.away.indexOf(k);
    if (k != null && i >= 0) { this.g.pause.away.splice(i, 1); this.resume(); }
  }
  offline(pid) {
    const p = this.g.players[pid];
    if (p) { p.awayAt = this.now; p.awayDone = false; }
  }

  /* ---------- lobby ---------- */
  ensure(pid) {
    const g = this.g;
    if (!g.players[pid]) g.players[pid] = { uid: rid(), team: null, awayAt: null };
    return g.players[pid];
  }
  join(pid, name) {
    const g = this.g;
    this.ensure(pid);
    if (!g.admin) g.admin = pid;
    if (this.teamOf(pid) >= 0) return;
    const n = clean(name);
    if (!n) return;
    if (g.phase !== "lobby") return this.io.tell(pid, "The auction has started. You can watch.");
    const maxT = g.cfg.teams || MAXT;
    if (this.live().length >= maxT) return this.io.tell(pid, `Room is full (${maxT} teams).`);
    const used = new Set(this.live().map((k) => g.teams[k].c));
    g.teams.push({ n, c: COLS.find((c) => !used.has(c)) || COLS[0], owner: pid, bot: false, ready: false, purse: g.cfg.purse, sq: [], xi: [], cap: null, vc: null, wk: null, lk: false, gone: false });
    g.players[pid].team = g.teams.length - 1;
  }
  rename(pid, name) {
    const k = this.teamOf(pid), n = clean(name);
    if (k < 0 || !n) return;
    this.g.teams[k].n = n;
  }
  setCfg(pid, c) {
    const g = this.g;
    if (!this.isAdmin(pid) || g.phase !== "lobby" || !c) return;
    const pick = (v, ok, d) => (ok.includes(+v) ? +v : d);
    g.cfg.purse = pick(c.purse, [2500, 5000, 7500, 10000, 12000], g.cfg.purse);
    g.cfg.max = pick(c.max, [5, 8, 11, 15, 18, 25], g.cfg.max);
    g.cfg.os = pick(c.os, [4, 6, 8, 99], g.cfg.os);
    g.cfg.t = pick(c.t, [0, 2, 3, 5, 10, 15, 20, 30], g.cfg.t);
    g.cfg.rtm = pick(c.rtm, [0, 1, 2], g.cfg.rtm ?? 1);
    g.cfg.teams = pick(c.teams, [2, 3, 4, 5, 6, 7, 8, 9, 10], g.cfg.teams || MAXT);
    while (this.live().length > g.cfg.teams) {
      let bi = -1;
      for (let i = g.teams.length - 1; i >= 0; i--) if (!g.teams[i].gone && g.teams[i].bot) { bi = i; break; }
      if (bi < 0) break;
      g.teams.splice(bi, 1);
      for (const p of Object.values(g.players)) { if (p.team > bi) p.team--; }
    }
    if (["shuffle", "star", "sets"].includes(c.order)) g.cfg.order = c.order;
    if (c.pools) {
      const p = { A: !!c.pools.A, L: !!c.pools.L, R: !!c.pools.R };
      if (p.A || p.L || p.R) g.cfg.pools = p;
    }
  }
  removeTeam(pid, k) {
    const g = this.g, t = g.teams[k];
    if (!this.isAdmin(pid) || !t || t.gone) return;
    if (g.phase === "lobby") {
      g.teams.splice(k, 1);
      for (const p of Object.values(g.players)) { if (p.team === k) p.team = null; else if (p.team > k) p.team--; }
      return;
    }
    t.gone = true;
    if (g.players[t.owner]) g.players[t.owner].team = null;
    const ai = g.pause.away.indexOf(k);
    if (ai >= 0) g.pause.away.splice(ai, 1);
    if (g.phase === "auction") {
      // their players go back into this round's list
      const back = t.sq.map((x) => x.i);
      g.q.push(...back);
      t.sq = [];
      const c = g.cur;
      if (c && !c.done) {
        if (c.lead === k || c.h.some((h) => h[1] === k)) { c.bid = P[c.i].b; c.lead = null; c.h = []; c.ps = c.ps.filter((x) => x !== k); this.startClock(g.cfg.t); }
        c.ps = c.ps.filter((x) => x !== k);
      }
      g.say = `${t.n} left. ${back.length ? back.length + (back.length > 1 ? " players return" : " player returns") + " to the auction." : ""}`.trim();
      if (this.live().length < 2) return this.finish();
      this.resume();
    } else if (g.phase === "pick") {
      this.maybeAllLocked();
    }
  }

  start(pid) {
    const g = this.g;
    if (!this.isAdmin(pid) || g.phase !== "lobby") return;
    if (this.live().length < 2) return this.io.tell(pid, "Need at least 2 teams.");
    const w = g.cfg.pools;
    let q = P.filter((p) => w[p.S]).map((p) => p.i);
    if (g.cfg.order === "shuffle") { for (let i = q.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [q[i], q[j]] = [q[j], q[i]]; } }
    else if (g.cfg.order === "star") q.sort((a, b) => P[b].rt - P[a].rt || a - b);
    else q.sort((a, b) => ORD.indexOf(P[a].r) - ORD.indexOf(P[b].r) || P[b].rt - P[a].rt);
    g.teams = g.teams.filter((t) => !t.gone);
    g.teams.forEach((t, k) => { Object.assign(t, { purse: g.cfg.purse, rtm: g.cfg.rtm ?? 0, sq: [], xi: [], cap: null, vc: null, wk: null, lk: false }); if (!t.bot && g.players[t.owner]) g.players[t.owner].team = k; });
    Object.assign(g, { phase: "auction", q, pos: 0, round: 1, unsold: [], cur: null, pause: { admin: false, away: [] }, flash: null, lastBid: null, nextAt: null, autoAt: null, botAt: null, say: "", res: null, log: [], react: null, stars: {} });
    this.present();
  }
  fillBots(pid) {
    const g = this.g;
    if (!this.isAdmin(pid) || g.phase !== "lobby") return;
    const target = g.cfg.teams || MAXT;
    const names = ["Bot · Super Kings", "Bot · Titans", "Bot · Royals", "Bot · Capitals", "Bot · Knight Riders", "Bot · Sunrisers", "Bot · Challengers", "Bot · Daredevils", "Bot · Chargers", "Bot · Warriors"];
    while (this.live().length < target) {
      const usedC = new Set(this.live().map((k) => g.teams[k].c));
      const usedN = new Set(this.live().map((k) => g.teams[k].n));
      const n = names.find((x) => !usedN.has(x)) || `Bot · Team ${this.live().length + 1}`;
      const c = COLS.find((x) => !usedC.has(x)) || COLS[this.live().length % COLS.length];
      g.teams.push({ n, c, owner: "bot-" + rid(), bot: true, ready: true, purse: g.cfg.purse, sq: [], xi: [], cap: null, vc: null, wk: null, lk: false, gone: false });
    }
  }
  clearBots(pid) {
    const g = this.g;
    if (!this.isAdmin(pid) || g.phase !== "lobby") return;
    for (let i = g.teams.length - 1; i >= 0; i--) {
      if (!g.teams[i].bot) continue;
      g.teams.splice(i, 1);
      for (const p of Object.values(g.players)) { if (p.team > i) p.team--; }
    }
  }
  toggleReady(pid) {
    const g = this.g, k = this.teamOf(pid);
    if (g.phase !== "lobby" || k < 0) return;
    g.teams[k].ready = !g.teams[k].ready;
  }
  toggleStar(pid, pi) {
    const g = this.g, i = +pi;
    if (g.phase !== "auction" || !Number.isInteger(i) || i < 0 || i >= P.length) return;
    if (!g.stars) g.stars = {};
    const cur = new Set(g.stars[pid] || []);
    if (cur.has(i)) cur.delete(i);
    else cur.add(i);
    g.stars[pid] = [...cur];
  }
  chat(pid, text) {
    const g = this.g, txt = clean(text, 140);
    if (!txt) return;
    const k = this.teamOf(pid);
    const t = k >= 0 ? g.teams[k] : null;
    if (!g.chat) g.chat = [];
    g.chat.push({ id: ++g.chatSeq || (g.chat.length + 1), n: t ? t.n : "Spectator", c: t ? t.c : "#8b93b0", text: txt });
    if (g.chat.length > 30) g.chat.splice(0, g.chat.length - 30);
  }
  react(pid, em) {
    const g = this.g;
    if (!["🔥", "💸", "💀", "🔨"].includes(em)) return;
    const k = this.teamOf(pid);
    const t = k >= 0 ? g.teams[k] : null;
    g.react = { id: ++g.reactSeq || 1, em, n: t ? t.n : "Fan", c: t ? t.c : "#e3c06e" };
  }
  rtmTarget(pi) {
    const g = this.g, tag = P[pi]?.T;
    if (!tag || !(g.cfg.rtm > 0)) return -1;
    const map = { MI: "mumbai", CSK: "chennai", RCB: "royal challengers", KKR: "kolkata", SRH: "sunrisers", RR: "rajasthan", DC: "delhi", PBKS: "punjab", GT: "gujarat", LSG: "lucknow" };
    const key = map[tag] || tag.toLowerCase();
    return this.live().find((k) => {
      const t = g.teams[k];
      return !t.bot && (t.rtm || 0) > 0 && (t.n.toLowerCase().includes(key) || t.n.toUpperCase() === tag);
    }) ?? -1;
  }
  rtmReply(pid, use) {
    const g = this.g, c = g.cur, k = this.teamOf(pid);
    if (g.phase !== "auction" || !c || !c.rtm || c.rtm.k !== k) return;
    if (use && g.teams[k].rtm > 0 && this.room(k) && g.teams[k].purse >= c.bid) {
      g.teams[k].rtm--;
      c.lead = k;
      c.rtm = null;
      this.finalizeSale(`${g.teams[k].n} used RTM!`);
    } else {
      c.rtm = null;
      this.finalizeSale();
    }
  }

  /* ---------- auction ---------- */
  present() {
    const g = this.g;
    g.autoAt = null; g.nextAt = null; g.botAt = null;
    if (g.pos >= g.q.length) {
      if (g.round === 1 && g.unsold.length && !this.full()) { g.round = 2; g.q = g.unsold; g.unsold = []; g.pos = 0; g.say = "Accelerated round: unsold players return"; }
      else return this.finish();
    }
    if (this.full()) return this.finish();
    const i = g.q[g.pos];
    g.cur = { i, bid: P[i].b, lead: null, h: [], ps: [], lot: ++g.lotSeq, endAt: null, rem: null, done: false };
    if (!(g.round === 2 && g.pos === 0)) g.say = "";
    this.startClock(g.cfg.t ? g.cfg.t + 5 : 0);
    this.checkAuto();
    this.scheduleBot();
  }
  startClock(sec) {
    const c = this.g.cur;
    if (!c) return;
    c.endAt = null; c.rem = null;
    if (!this.g.cfg.t || !sec) return;
    if (this.running()) c.endAt = this.now + sec * 1000; else c.rem = sec * 1000;
  }
  freeze() {
    const c = this.g.cur;
    if (c && !c.done && c.endAt != null) { c.rem = Math.max(0, c.endAt - this.now); c.endAt = null; }
    this.g.autoAt = null; this.g.botAt = null;
  }
  resume() {
    const c = this.g.cur;
    if (!this.running() || !c || c.done) return;
    if (c.rem != null && this.g.cfg.t) { c.endAt = this.now + Math.max(c.rem, 3000); c.rem = null; }
    this.checkAuto();
    this.scheduleBot();
  }
  checkAuto() {
    const g = this.g, c = g.cur;
    g.autoAt = null;
    if (!c || c.done || !this.running()) return;
    const nb = this.nextBid();
    const left = this.live().filter((k) => {
      const t = g.teams[k];
      const res = Math.max(0, (g.cfg.max - t.sq.length - 1) * 20);
      return k !== c.lead && !c.ps.includes(k) && this.room(k) && t.purse - nb >= res;
    });
    if (!left.length) { g.autoAt = this.now + AUTO_MS; g.say = c.lead != null ? "Everyone else passed" : "No bidders"; }
  }
  bid(pid, d) {
    const g = this.g, c = g.cur, k = this.teamOf(pid);
    if (k < 0 || g.phase !== "auction" || !c || d.lot !== c.lot) return;
    const nb = this.nextBid();
    let a = nb;
    if (d.m === "jump" && JUMPS.includes(d.j)) a = (c.lead == null ? P[c.i].b : c.bid) + d.j;
    else if (d.m === "abs") { a = Math.round(+d.a); if (!(a > 0)) return; if (a < nb) return this.io.tell(pid, `Someone bid first. Minimum is now ${fmt(nb)}`); }
    if (a < nb) a = nb;
    const w = this.whyNot(k, a);
    if (w) return this.io.tell(pid, w);
    c.h.push([c.bid, c.lead]); c.bid = a; c.lead = k;
    c.ps = c.ps.filter((x) => x !== k);
    g.lastBid = { id: ++g.bidSeq, k, a };
    const prevK = c.h.length ? c.h[c.h.length - 1][1] : null;
    if (a >= 1500 && c.h.length >= 4) g.say = `🔥 Bidding war! ${fmt(a)} for ${P[c.i].n}!`;
    else if (prevK != null && prevK !== k && c.h.length >= 2) g.say = `⚔️ ${g.teams[k].n} vs ${g.teams[prevK].n}!`;
    else if (a >= 1000) g.say = `💰 Big money! ${fmt(a)} on the board!`;
    else g.say = "";
    this.startClock(g.cfg.t);
    this.checkAuto();
    this.scheduleBot();
  }
  pass(pid, d) {
    const g = this.g, c = g.cur, k = this.teamOf(pid);
    if (k < 0 || g.phase !== "auction" || !c || c.done || d.lot !== c.lot || k === c.lead) return;
    const i = c.ps.indexOf(k);
    if (d.on && i < 0) c.ps.push(k); else if (!d.on && i >= 0) c.ps.splice(i, 1);
    this.checkAuto();
    this.scheduleBot();
  }
  botMaxVal(k, pi) {
    const g = this.g, t = g.teams[k], p = P[pi];
    const scale = g.cfg.purse / 12000;
    const baseCap = p.rt >= 92 ? 2000 : p.rt >= 86 ? 1400 : p.rt >= 80 ? 900 : p.rt >= 74 ? 500 : 220;
    const jitter = 0.75 + (((k * 17 + pi * 31 + g.lotSeq * 7) % 11) / 20);
    const reserve = Math.max(0, (g.cfg.max - t.sq.length - 1) * 30);
    const maxAffordable = Math.max(0, t.purse - reserve);
    return Math.min(maxAffordable, Math.round(baseCap * scale * jitter));
  }
  scheduleBot() {
    const g = this.g, c = g.cur;
    g.botAt = null;
    if (g.phase !== "auction" || !c || c.done || !this.running()) return;
    const nb = this.nextBid();
    let any = false;
    for (const k of this.live()) {
      const t = g.teams[k];
      if (!t.bot || k === c.lead || c.ps.includes(k) || !this.room(k)) continue;
      if (nb <= this.botMaxVal(k, c.i)) { any = true; break; }
      else c.ps.push(k);
    }
    if (!any) { this.checkAuto(); return; }
    g.botAt = this.now + 750 + ((c.lot * 137 + c.bid) % 650);
  }
  runBot() {
    const g = this.g, c = g.cur;
    g.botAt = null;
    if (g.phase !== "auction" || !c || c.done || !this.running()) return;
    const nb = this.nextBid();
    const willing = this.live().filter((k) => {
      const t = g.teams[k];
      return t.bot && k !== c.lead && !c.ps.includes(k) && this.room(k) && nb <= this.botMaxVal(k, c.i);
    });
    if (!willing.length) { this.checkAuto(); return; }
    const k = willing[(c.lot + c.h.length) % willing.length];
    c.h.push([c.bid, c.lead]); c.bid = nb; c.lead = k;
    g.lastBid = { id: ++g.bidSeq, k, a: nb };
    const prevK = c.h.length ? c.h[c.h.length - 1][1] : null;
    if (nb >= 1500 && c.h.length >= 4) g.say = `🔥 Bidding war! ${fmt(nb)} for ${P[c.i].n}!`;
    else if (prevK != null && prevK !== k && c.h.length >= 2) g.say = `⚔️ ${g.teams[k].n} vs ${g.teams[prevK].n}!`;
    else g.say = "";
    this.startClock(g.cfg.t);
    this.checkAuto();
    this.scheduleBot();
  }
  hammer() {
    const g = this.g, c = g.cur;
    if (!c || c.done) return;
    c.endAt = null; c.rem = null; g.autoAt = null; g.botAt = null;
    if (c.lead != null && !g.teams[c.lead].gone) {
      const rk = this.rtmTarget(c.i);
      if (rk >= 0 && rk !== c.lead && this.room(rk) && g.teams[rk].purse >= c.bid && !c.rtm) {
        c.rtm = { k: rk, endAt: this.now + 6000 };
        g.say = `RTM chance for ${g.teams[rk].n}!`;
        return;
      }
    }
    this.finalizeSale();
  }
  finalizeSale(note) {
    const g = this.g, c = g.cur;
    if (!c || c.done) return;
    c.done = true; c.endAt = null; c.rem = null; c.rtm = null; g.autoAt = null; g.botAt = null;
    if (!g.log) g.log = [];
    if (c.lead != null && !g.teams[c.lead].gone) {
      const t = g.teams[c.lead];
      t.purse -= c.bid; t.sq.push({ i: c.i, pr: c.bid });
      g.flash = { id: ++g.flashSeq, sold: true, i: c.i, k: c.lead, pr: c.bid };
      g.log.unshift({ i: c.i, sold: true, k: c.lead, pr: c.bid });
      g.say = note || `Sold to ${t.n} · ${fmt(c.bid)}`;
    } else {
      g.unsold.push(c.i);
      g.flash = { id: ++g.flashSeq, sold: false, i: c.i };
      g.log.unshift({ i: c.i, sold: false });
      g.say = "Unsold";
    }
    if (g.log.length > 120) g.log.length = 120;
    g.pos++;
    g.nextAt = this.now + GAP_MS;
  }

  /* ---------- host controls ---------- */
  togglePause(pid, on) {
    const g = this.g, k = this.teamOf(pid);
    if (g.phase !== "auction" || (!this.isAdmin(pid) && k < 0)) return;
    if (on && !g.pause.admin) {
      this.freeze();
      g.pause.admin = true;
      g.pause.by = k >= 0 ? g.teams[k].n : "Host";
    } else if (!on && g.pause.admin) {
      g.pause.admin = false;
      g.pause.by = null;
      this.resume();
    }
  }
  host(pid, d) {
    const g = this.g;
    if (!this.isAdmin(pid)) return;
    const c = g.cur, live = g.phase === "auction" && c;
    switch (d.k) {
      case "pause":
        return this.togglePause(pid, !!d.on);
      case "undo":
        if (!live || c.done || !c.h.length) return;
        [c.bid, c.lead] = c.h.pop(); c.ps = c.ps.filter((x) => !g.teams[x]?.bot); this.startClock(g.cfg.t); this.checkAuto(); this.scheduleBot(); g.say = "Bid undone";
        return;
      case "sold":
        if (live && !c.done && c.lead != null) this.hammer();
        return;
      case "unsold":
        if (live && !c.done) { c.lead = null; this.hammer(); }
        return;
      case "timer":
        if ([0, 2, 3, 5, 10, 15, 20, 30].includes(+d.t)) { g.cfg.t = +d.t; if (live && !c.done) { this.startClock(g.cfg.t); this.checkAuto(); } }
        return;
      case "filter": {
        const cap = +d.maxBase || 0;
        if (!live || !(cap > 0)) return;
        const head = g.q.slice(0, g.pos + 1);
        const tail = g.q.slice(g.pos + 1).filter((i) => P[i].b <= cap);
        g.q = head.concat(tail);
        g.unsold = g.unsold.filter((i) => P[i].b <= cap);
        g.say = `Filtered remaining lots: base ≤ ${fmt(cap)} (${tail.length} left)`;
        return;
      }
      case "staronly": {
        if (!live) return;
        const wanted = new Set();
        for (const arr of Object.values(g.stars || {})) for (const x of arr) wanted.add(x);
        if (!wanted.size) return this.io.tell(pid, "No players starred yet — star targets in Pool first.");
        const head = g.q.slice(0, g.pos + 1);
        const tail = g.q.slice(g.pos + 1).filter((i) => wanted.has(i));
        for (let i = tail.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [tail[i], tail[j]] = [tail[j], tail[i]]; }
        g.q = head.concat(tail);
        g.unsold = g.unsold.filter((i) => wanted.has(i));
        g.say = `★ Starred only & shuffled (${tail.length} left)`;
        return;
      }
      case "end":
        if (g.phase === "auction") this.finish();
        return;
      case "autodraft": {
        if (g.phase !== "auction") return;
        const owned = new Set(g.teams.flatMap((t) => t.sq.map((x) => x.i)));
        const basePool = g.q.slice(g.pos).concat(g.unsold);
        const inBase = new Set(basePool);
        const extra = P.map((p) => p.i).filter((i) => !owned.has(i) && !inBase.has(i));
        const pool = basePool.concat(extra);
        const teams = this.live();
        if (!g.log) g.log = [];
        let ptr = 0;
        for (const pi of pool) {
          if (this.full()) break;
          const p = P[pi];
          for (let step = 0; step < teams.length; step++) {
            const k = teams[(ptr + step) % teams.length];
            const t = g.teams[k];
            if (t.sq.length < g.cfg.max && !(p.os && this.osN(t) >= g.cfg.os) && t.purse >= p.b) {
              t.purse -= p.b;
              t.sq.push({ i: pi, pr: p.b });
              g.log.unshift({ i: pi, sold: true, k, pr: p.b });
              ptr = (ptr + step + 1) % teams.length;
              break;
            }
          }
        }
        if (g.log.length > 120) g.log.length = 120;
        this.finish();
        return;
      }
      case "results":
        if (g.phase === "pick") this.results();
        return;
      case "again":
        if (g.phase !== "done") return;
        g.teams = g.teams.filter((t) => !t.gone && (t.bot || g.players[t.owner]));
        g.teams.forEach((t, k) => { Object.assign(t, { sq: [], xi: [], cap: null, vc: null, wk: null, lk: false, ready: !!t.bot, purse: g.cfg.purse }); if (!t.bot && g.players[t.owner]) g.players[t.owner].team = k; });
        Object.assign(g, { phase: "lobby", cur: null, res: null, flash: null, lastBid: null, botAt: null, say: "", pause: { admin: false, away: [] } });
        return;
      case "kick":
        return this.removeTeam(pid, d.team | 0);
    }
  }

  finish() {
    const g = this.g;
    Object.assign(g, { phase: "pick", cur: null, nextAt: null, autoAt: null, botAt: null, say: "", pause: { admin: false, away: [] } });
    g.teams.forEach((t) => {
      t.xi = []; t.cap = t.vc = t.wk = null;
      if (t.bot && !t.gone && t.sq.length) this.autoXI(t);
      else t.lk = t.gone || !t.sq.length;
    });
    this.maybeAllLocked();
  }

  /* ---------- Playing XI ---------- */
  xiTarget(t) { const ind = t.sq.filter((x) => !P[x.i].os).length, ov = t.sq.length - ind; return Math.min(11, ind + Math.min(4, ov)); }
  xiCheck(t, ids) {
    const own = new Set(t.sq.map((x) => x.i));
    if (ids.some((i) => !own.has(i)) || new Set(ids).size !== ids.length) return "Those players are not all in your squad";
    const sel = ids.map((i) => P[i]), tg = this.xiTarget(t);
    if (sel.length !== tg) return `Pick exactly ${tg} players`;
    if (sel.filter((p) => p.os).length > 4) return "Max 4 overseas";
    if (t.sq.some((x) => P[x.i].r === "WK") && !sel.some((p) => p.r === "WK")) return "Include a wicketkeeper";
    return "";
  }
  roleCheck(r, ids) {
    if (!ids.includes(r.cap)) return "Pick a captain";
    if (ids.length > 1 && (!ids.includes(r.vc) || r.vc === r.cap)) return "Pick a vice-captain";
    const wks = ids.filter((i) => P[i].r === "WK");
    if (wks.length && !wks.includes(r.wk)) return "Pick your wicketkeeper";
    return "";
  }
  xi(pid, d) {
    const g = this.g, k = this.teamOf(pid);
    if (k < 0 || g.phase !== "pick") return;
    const t = g.teams[k];
    if (d.unlock) { t.lk = false; return; }
    const ids = (Array.isArray(d.ids) ? d.ids : []).map(Number).filter(Number.isInteger);
    const r = { cap: d.cap == null ? null : +d.cap, vc: d.vc == null ? null : +d.vc, wk: d.wk == null ? null : +d.wk };
    const e = this.xiCheck(t, ids) || this.roleCheck(r, ids);
    if (e) return this.io.tell(pid, e);
    Object.assign(t, { xi: ids, cap: r.cap, vc: ids.length > 1 ? r.vc : null, wk: ids.some((i) => P[i].r === "WK") ? r.wk : null, lk: true });
    this.maybeAllLocked();
  }
  autoXI(t) {
    const tg = this.xiTarget(t), pool = t.sq.map((x) => P[x.i]).sort((a, b) => b.rt - a.rt), pick = [];
    let os = 0;
    const wk = pool.find((p) => p.r === "WK");
    if (wk) { pick.push(wk); if (wk.os) os++; }
    for (const p of pool) { if (pick.length >= tg) break; if (pick.includes(p) || (p.os && os >= 4)) continue; pick.push(p); if (p.os) os++; }
    const w = { BAT: 0, WK: 1, AR: 2, BOWL: 3 };
    const byRt = pick.slice().sort((a, b) => b.rt - a.rt);
    pick.sort((a, b) => w[a.r] - w[b.r] || b.rt - a.rt);
    Object.assign(t, { xi: pick.map((p) => p.i), cap: byRt[0]?.i ?? null, vc: byRt[1]?.i ?? null, wk: wk ? wk.i : null, lk: true, auto: true });
  }
  maybeAllLocked() {
    const g = this.g;
    if (g.phase === "pick" && g.teams.every((t) => t.gone || t.lk)) this.results();
  }
  results() {
    const g = this.g;
    g.teams.forEach((t) => { if (!t.gone && !t.lk && t.sq.length) this.autoXI(t); });
    const score = g.teams.map((t) => Math.round((t.xi.reduce((s, i) => s + P[i].rt, 0) / 11) * 10) / 10);
    const spent = (k) => g.cfg.purse - g.teams[k].purse;
    const order = this.live().sort((a, b) => score[b] - score[a] || spent(b) - spent(a));
    let big = null, steal = null;
    for (const k of this.live()) {
      const t = g.teams[k];
      for (const x of t.sq) {
        if (!big || x.pr > big.pr) big = { i: x.i, k, pr: x.pr };
        const val = P[x.i].rt / Math.max(20, x.pr);
        if (!steal || val > steal.val) steal = { i: x.i, k, pr: x.pr, val };
      }
    }
    g.res = { order, score, awards: { big, steal: steal ? { i: steal.i, k: steal.k, pr: steal.pr } : null }, aiPending: true, ai: false, reason: "", analysis: {}, simPending: false, sim: null };
    g.phase = "done";
  }
  requestSim(pid) {
    const g = this.g;
    if (g.phase !== "done" || !g.res || g.res.sim || g.res.simPending || g.res.order.length < 2) return;
    if (!this.isAdmin(pid) && this.teamOf(pid) < 0) return;
    g.res.simPending = true;
  }

  /* ---------- clock: called after every event and on alarms ---------- */
  tick() {
    const g = this.g, now = this.now;
    // phones that have been gone too long
    for (const [pid, p] of Object.entries(g.players)) {
      if (p.awayAt == null || p.awayDone || now - p.awayAt < AWAY_MS || this.io.online(pid)) continue;
      p.awayDone = true;
      if (g.admin === pid) {
        const next = Object.keys(g.players).find((q) => q !== pid && this.io.online(q) && this.teamOf(q) >= 0) || Object.keys(g.players).find((q) => q !== pid && this.io.online(q));
        if (next) { g.admin = next; }
      }
      const k = this.teamOf(pid);
      if (g.phase === "auction" && k >= 0 && !g.pause.away.includes(k)) { this.freeze(); g.pause.away.push(k); }
    }
    if (g.phase !== "auction" || !g.cur) return;
    const c = g.cur;
    if (!c.done && this.running()) {
      if (c.rtm) {
        if (now >= c.rtm.endAt) { c.rtm = null; this.finalizeSale(); }
        return;
      }
      if (g.botAt != null && now >= g.botAt) this.runBot();
      if (!c.done && ((c.endAt != null && now >= c.endAt) || (g.autoAt != null && now >= g.autoAt))) this.hammer();
    }
    if (c.done && g.nextAt != null && now >= g.nextAt && this.running()) this.present();
  }
  nextWake() {
    const g = this.g, t = [];
    for (const [pid, p] of Object.entries(g.players)) if (p.awayAt != null && !p.awayDone && !this.io.online(pid)) t.push(p.awayAt + AWAY_MS);
    if (g.phase === "auction" && g.cur && this.running()) {
      if (!g.cur.done) {
        if (g.cur.rtm) t.push(g.cur.rtm.endAt);
        else { if (g.cur.endAt != null) t.push(g.cur.endAt); if (g.autoAt != null) t.push(g.autoAt); if (g.botAt != null) t.push(g.botAt); }
      }
      else if (g.nextAt != null) t.push(g.nextAt);
    }
    return t.length ? Math.min(...t) : null;
  }

  /* ---------- what every phone sees ---------- */
  view() {
    const g = this.g, now = this.now, c = g.cur;
    const v = {
      phase: g.phase, cfg: g.cfg, say: g.say, flash: g.flash, lastBid: g.lastBid, res: g.res, chat: g.chat || [], log: g.log || [], react: g.react || null,
      admin: g.players[g.admin]?.uid || null,
      teams: g.teams.map((t) => ({ n: t.n, c: t.c, bot: !!t.bot, rdy: !!t.ready, rtm: t.rtm ?? 0, uid: g.players[t.owner]?.uid || null, on: !!t.bot || this.io.online(t.owner), purse: t.purse, sq: t.sq, xi: t.xi, cap: t.cap, vc: t.vc, wk: t.wk, lk: t.lk, gone: t.gone, auto: !!t.auto })),
      watchers: Object.keys(g.players).filter((pid) => this.teamOf(pid) < 0 && this.io.online(pid)).length,
      pause: { admin: g.pause.admin, away: g.pause.away.slice(), by: g.pause.by || null },
      lots: { pos: g.pos, total: g.q.length, round: g.round, unsold: g.unsold.length },
      upcoming: g.phase === "auction" ? g.q.slice(g.pos + 1, g.pos + 60) : [],
      starred: g.phase === "auction" ? [...new Set(Object.values(g.stars || {}).flat())] : [],
    };
    if (c) v.cur = { i: c.i, bid: c.bid, lead: c.lead, ps: c.ps, lot: c.lot, done: c.done, rtm: c.rtm ? { k: c.rtm.k, endIn: Math.max(0, c.rtm.endAt - now) } : null, next: c.done ? c.bid : this.nextBid(), h: c.h.length, t: g.cfg.t, endIn: c.endAt != null ? Math.max(0, c.endAt - now) : null, rem: c.rem };
    return v;
  }

  /* ---------- message router ---------- */
  handle(pid, m) {
    switch (m.t) {
      case "join": return this.join(pid, m.n);
      case "name": return this.rename(pid, m.n);
      case "cfg": return this.setCfg(pid, m.cfg);
      case "bots": return this.fillBots(pid);
      case "clearbots": return this.clearBots(pid);
      case "ready": return this.toggleReady(pid);
      case "star": return this.toggleStar(pid, m.i);
      case "chat": return this.chat(pid, m.text);
      case "react": return this.react(pid, m.em);
      case "pause": return this.togglePause(pid, !!m.on);
      case "rtm": return this.rtmReply(pid, !!m.use);
      case "sim": return this.requestSim(pid);
      case "start": return this.start(pid);
      case "bid": return this.bid(pid, m);
      case "pass": return this.pass(pid, m);
      case "xi": return this.xi(pid, m);
      case "host": return this.host(pid, m);
    }
  }
}
