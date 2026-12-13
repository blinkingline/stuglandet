// Authoritative game server: one persisted room per invite link (games continue while a player is offline). Serves the built client too.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomInt } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { Action, GameState, Player, RuleError, apply, newGame, Rng } from '../src/engine';
import { C2S, EXPIRE_MS, Meta, ROOM_RE, S2C } from '../src/protocol';
import { SavedRoom, Store } from './store';
import type { SessionUser } from '../vendor/geebkit/session';
import { GeebOpts, accountFor, bindAccount, makeReporter, pickSeat } from '../vendor/geebkit/seats';

const rng: Rng = () => randomInt(0, 2 ** 32) / 2 ** 32;

const KEEP_AFTER_END_MS = 7 * 24 * 3600 * 1000; // finished/cancelled games stay viewable this long

interface Seat { token: string; ws: WebSocket | null; user: SessionUser | null }
interface Room {
  id: string; state: GameState; seats: [Seat | null, Seat | null];
  rematch: Set<Player>; created: number; lastMove: number; cancelled: boolean;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.map': 'application/json',
};

function cleanAction(a: unknown): Action | null {
  if (!a || typeof a !== 'object') return null;
  const o = a as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' && /^[0-9][a-z]$/.test(v) ? v : null);
  const die = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 3 ? v : null);
  switch (o.type) {
    case 'roll': return { type: 'roll' };
    case 'keep': return { type: 'keep' };
    case 'setup': { const plot = str(o.plot); return plot ? { type: 'setup', plot } : null; }
    case 'place': { const d = die(o.die), plot = str(o.plot); return d !== null && plot ? { type: 'place', die: d, plot } : null; }
    case 'swap': { const d = die(o.die), plot = str(o.plot); return d !== null && plot ? { type: 'swap', die: d, plot } : null; }
    case 'skip': { const d = die(o.die); return d !== null ? { type: 'skip', die: d } : null; }
    case 'move': { const d = die(o.die), from = str(o.from), to = str(o.to); return d !== null && from && to ? { type: 'move', die: d, from, to } : null; }
    default: return null;
  }
}

export interface RunningServer { port: number; close(): Promise<void>; rooms: Map<string, Room>; sweepNow(): void }

export function startServer(opts: { geeb?: GeebOpts; port: number; dataDir: string; staticDir?: string; host?: string; maxMsgPerSec?: number; now?: () => number; sweepMs?: number }): Promise<RunningServer> {
  const now = opts.now ?? Date.now;
  const store = new Store(opts.dataDir);
  const rooms = new Map<string, Room>();
  const staticDir = opts.staticDir ? path.resolve(opts.staticDir) : null;
  const geeb = opts.geeb;

  for (const r of store.loadAll()) {
    rooms.set(r.id, { id: r.id, state: r.state, created: r.created, lastMove: r.lastMove, cancelled: r.cancelled, rematch: new Set(),
      seats: r.tokens.map((t, i) => (t ? { token: t, ws: null, user: r.users?.[i] ?? null } : null)) as Room['seats'] });
  }
  const persist = (r: Room) => {
    const saved: SavedRoom = { id: r.id, state: r.state, created: r.created, lastMove: r.lastMove, cancelled: r.cancelled,
      tokens: [r.seats[0]?.token ?? null, r.seats[1]?.token ?? null], users: [r.seats[0]?.user ?? null, r.seats[1]?.user ?? null] };
    store.save(saved);
  };
  const meta = (r: Room): Meta => ({ lastMove: r.lastMove, cancelled: r.cancelled, expiresAt: r.lastMove + EXPIRE_MS });
  /** Tell the hub where this game stands so signed-in players see it in their game list and turn queue. */
  const reportTo = makeReporter(geeb, 'cabins', 'Cabin Country');
  const report = (r: Room) => reportTo({ id: r.id, lastMove: r.lastMove, cancelled: r.cancelled, over: r.state.phase === 'over', seats: r.seats, turns: () => [r.state.current],
    result: () => ({ winners: r.state.winners ?? [], scores: r.state.scores ? [r.state.scores[0].total, r.state.scores[1].total] : undefined }) });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/healthz') { res.writeHead(200); res.end('ok'); return; }
      if (!staticDir) { res.writeHead(404); res.end(); return; }
      let rel = decodeURIComponent(url.pathname);
      if (rel.endsWith('/')) rel += 'index.html';
      let file = path.join(staticDir, path.normalize(rel));
      if (!file.startsWith(staticDir)) { res.writeHead(403); res.end(); return; }
      let data: Buffer;
      try { data = await readFile(file); } catch { file = path.join(staticDir, 'index.html'); data = await readFile(file); }
      const ext = path.extname(file);
      res.writeHead(200, {
        'content-type': MIME[ext] ?? 'application/octet-stream',
        'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
      });
      res.end(data);
    } catch { res.writeHead(500); res.end(); }
  });

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
  const send = (ws: WebSocket | null, m: S2C) => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
  const presence = (r: Room): [boolean, boolean] => [0, 1].map((i) => r.seats[i]?.ws?.readyState === WebSocket.OPEN) as [boolean, boolean];
  const joined = (r: Room): [boolean, boolean] => [!!r.seats[0], !!r.seats[1]];
  const broadcast = (r: Room, m: S2C | ((seat: Player) => S2C)) => r.seats.forEach((s, i) => send(s?.ws ?? null, typeof m === 'function' ? m(i as Player) : m));
  const sendPresence = (r: Room) => broadcast(r, { t: 'presence', present: presence(r), joined: joined(r) });
  /** Cancel a room whose last move is too old. Returns true if it is (now) cancelled. */
  function checkExpiry(r: Room): boolean {
    if (r.cancelled) return true;
    if (r.state.phase !== 'over' && now() - r.lastMove > EXPIRE_MS) { r.cancelled = true; persist(r); report(r); broadcast(r, { t: 'cancelled', meta: meta(r) }); return true; }
    return false;
  }

  wss.on('connection', (ws, req) => {
    const acct = accountFor(geeb, req, now());
    let room: Room | null = null;
    let seat: Player | null = null;
    let burst = 0;
    const tick = setInterval(() => (burst = 0), 1000);
    (ws as WebSocket & { alive?: boolean }).alive = true;
    ws.on('pong', () => ((ws as WebSocket & { alive?: boolean }).alive = true));

    ws.on('message', (raw) => { try {
      if (++burst > (opts.maxMsgPerSec ?? 20)) { ws.close(1008, 'slow down'); return; }
      let m: C2S;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (!m || typeof m !== 'object') return;

      if (m.t === 'hello') {
        if (room || typeof m.room !== 'string' || !ROOM_RE.test(m.room)) { send(ws, { t: 'err', msg: 'bad room' }); return; }
        let r = rooms.get(m.room);
        if (!r) {
          if (rooms.size >= 5000) { send(ws, { t: 'err', msg: 'server busy' }); return; }
          const t = now();
          r = { id: m.room, state: newGame(rng), seats: [null, null], rematch: new Set(), created: t, lastMove: t, cancelled: false };
          rooms.set(r.id, r);
        }
        checkExpiry(r);
        let s = pickSeat(r.seats, acct, m.token) as Player | null;
        if (s === null) {
          const free = r.seats.findIndex((x) => x === null);
          if (free < 0) { send(ws, { t: 'full' }); ws.close(); return; }
          s = free as Player;
          r.seats[s] = { token: randomBytes(16).toString('hex'), ws: null, user: null };
          if (s === 1 && !r.cancelled) r.lastMove = now(); // the clock starts when the game starts
        }
        bindAccount(r.seats, s, acct); // signing in on a guest seat claims it for your account
        r.seats[s]!.ws = ws; room = r; seat = s;
        persist(r); report(r);
        send(ws, { t: 'welcome', seat: s, token: r.seats[s]!.token, state: r.state, present: presence(r), joined: joined(r), meta: meta(r), account: r.seats[s]!.user ? { name: r.seats[s]!.user!.name } : null });
        sendPresence(r);
        return;
      }
      if (!room || seat === null) return;

      if (m.t === 'act') {
        if (checkExpiry(room)) { send(ws, { t: 'err', msg: 'This game was cancelled after 7 days without a move.' }); return; }
        if (!room.seats[0] || !room.seats[1]) { send(ws, { t: 'err', msg: 'Waiting for your friend to join.' }); return; }
        const action = cleanAction(m.action);
        if (!action) { send(ws, { t: 'err', msg: 'bad action' }); return; }
        try {
          room.state = apply(room.state, seat, action, rng);
        } catch (e) {
          send(ws, { t: 'err', msg: e instanceof RuleError ? e.message : 'bad action' });
          return;
        }
        room.lastMove = now(); persist(room); report(room);
        const r = room; broadcast(r, { t: 'update', action, state: r.state, meta: meta(r) });
      } else if (m.t === 'rematch') {
        if (room.state.phase !== 'over' || room.cancelled) return;
        room.rematch.add(seat);
        if (room.rematch.size === 2) {
          const r = room; r.rematch.clear(); r.state = newGame(rng); r.lastMove = now(); persist(r); report(r);
          broadcast(r, { t: 'reset', state: r.state, meta: meta(r) });
        } else {
          room.seats.forEach((x, i) => { if (i !== seat) send(x?.ws ?? null, { t: 'rematch', from: seat as Player }); });
        }
      }
    } catch (e) { if (process.env.DBG) console.error('handler error', e); ws.close(1011); } });

    ws.on('close', () => {
      clearInterval(tick);
      if (room && seat !== null && room.seats[seat]?.ws === ws) {
        room.seats[seat]!.ws = null;
        sendPresence(room);
      }
    });
    ws.on('error', () => ws.terminate());
  });

  // heartbeat, expiry, and clearing out rooms that ended long ago
  function sweep() {
    for (const [id, r] of rooms) {
      checkExpiry(r);
      const ended = r.cancelled || r.state.phase === 'over';
      if (ended && now() - r.lastMove > EXPIRE_MS + KEEP_AFTER_END_MS && presence(r).every((x) => !x)) { rooms.delete(id); store.remove(id); }
    }
  }
  const timer = setInterval(() => {
    wss.clients.forEach((c) => { const w = c as WebSocket & { alive?: boolean }; if (w.alive === false) { w.terminate(); return; } w.alive = false; w.ping(); });
    sweep();
  }, opts.sweepMs ?? 25000);

  return new Promise((resolve) => {
    server.listen(opts.port, opts.host ?? '0.0.0.0', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        port, rooms, sweepNow: sweep,
        close: () => new Promise<void>((done) => {
          clearInterval(timer);
          wss.clients.forEach((c) => c.terminate());
          wss.close(() => server.close(() => done()));
        }),
      });
    });
  });
}
