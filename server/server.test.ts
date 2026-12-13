import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from './index';
import { randomAction } from '../src/ai';
import type { GameState, Player } from '../src/engine';
import { EXPIRE_MS, S2C, C2S } from '../src/protocol';
import { COOKIE, signSession } from '../vendor/geebkit/session';
import type { GameEvent } from '../vendor/geebkit/hub-client';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'cc-'));

function client(port: number, room: string, token?: string, headers?: Record<string, string>) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers });
  const inbox: S2C[] = []; let waiter: ((m: S2C) => void) | null = null;
  ws.on('message', (d) => { const m = JSON.parse(d.toString()) as S2C; if (process.env.DBG) console.log(room, m.t, m.t === 'err' ? (m as any).msg : ''); if (waiter) { const w = waiter; waiter = null; w(m); } else inbox.push(m); });
  const next = (pred: (m: S2C) => boolean = () => true) => new Promise<S2C>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for message; inbox=' + JSON.stringify(inbox.map((m) => m.t)))), 4000);
    const done = (m: S2C) => { clearTimeout(timer); resolve(m); };
    const pump = (): void => {
      while (inbox.length) { const m = inbox.shift()!; if (pred(m)) return done(m); if (m.t === 'err') { clearTimeout(timer); return reject(new Error('server error: ' + m.msg)); } }
      waiter = (m) => (pred(m) ? done(m) : m.t === 'err' ? (clearTimeout(timer), reject(new Error('server error: ' + m.msg))) : pump());
    };
    pump();
  });
  const send = (m: C2S) => ws.send(JSON.stringify(m));
  const open = new Promise<void>((r) => ws.on('open', () => { send({ t: 'hello', room, token }); r(); }));
  return { ws, next, send, open };
}

describe('server', () => {
  it('seats two players, enforces turns, plays a full game, reconnects and rematches', async () => {
    const srv = await startServer({ port: 0, host: '127.0.0.1', maxMsgPerSec: 1e9, dataDir: tmp() });
    const room = 'abcd1234wxyz';
    const a = client(srv.port, room); await a.open;
    const wa = (await a.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>;
    expect(wa.seat).toBe(0);
    // acting before the friend arrives is refused
    a.send({ t: 'act', action: { type: 'roll' } });
    expect(((await a.next((m) => m.t === 'err')) as Extract<S2C, { t: 'err' }>).msg).toMatch(/friend/i);

    const b = client(srv.port, room); await b.open;
    const wb = (await b.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>;
    expect(wb.seat).toBe(1);
    const c = client(srv.port, room); await c.open;
    expect((await c.next()).t).toBe('full');

    let state: GameState = wa.state;
    const seats: Record<number, ReturnType<typeof client>> = { 0: a, 1: b };
    // wrong player cannot act
    const wrong = (1 - state.current) as Player;
    seats[wrong].send({ t: 'act', action: state.phase === 'setup' ? { type: 'setup', plot: '0a' } : { type: 'roll' } });
    expect((await seats[wrong].next((m) => m.t === 'err')).t).toBe('err');

    let steps = 0;
    while (state.phase !== 'over' && steps++ < 4000) {
      const who = state.current;
      seats[who].send({ t: 'act', action: randomAction(state) });
      const ua = (await a.next((m) => m.t === 'update')) as Extract<S2C, { t: 'update' }>;
      const ub = (await b.next((m) => m.t === 'update')) as Extract<S2C, { t: 'update' }>;
      expect(ub.state).toEqual(ua.state);
      state = ua.state;
    }
    expect(state.phase).toBe('over');

    if (process.env.DBG) console.log('STAGE game over');
    // reconnect with token keeps the seat
    a.ws.close();
    const a2 = client(srv.port, room, wa.token); await a2.open;
    const wa2 = (await a2.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>;
    expect(wa2.seat).toBe(0); expect(wa2.state.phase).toBe('over');

    if (process.env.DBG) console.log('STAGE reconnected');
    // rematch needs both
    a2.send({ t: 'rematch' });
    expect((await b.next((m) => m.t === 'rematch')).t).toBe('rematch');
    b.send({ t: 'rematch' });
    const reset = (await a2.next((m) => m.t === 'reset')) as Extract<S2C, { t: 'reset' }>;
    expect(reset.state.phase).toBe('setup');
    [a2, b, c].forEach((x) => x.ws.terminate());
    await srv.close();
  }, 60000);

  it('keeps a game across a server restart, lets one player move while the other is offline, and cancels after 7 days', async () => {
    let clock = 1_000_000; const dir = tmp(); const room = 'persist1234';
    let srv = await startServer({ port: 0, host: '127.0.0.1', maxMsgPerSec: 1e9, dataDir: dir, now: () => clock });
    const a = client(srv.port, room); await a.open;
    const wa = (await a.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>;
    const b = client(srv.port, room); await b.open;
    const wb = (await b.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>;
    expect(wb.joined).toEqual([true, true]);
    // the player NOT on the move goes offline; the one on the move still plays
    const moverSeat = wa.state.current, mover = moverSeat === 0 ? a : b, other = moverSeat === 0 ? b : a;
    const otherToken = moverSeat === 0 ? wb.token : wa.token;
    other.ws.close(); await mover.next((m) => m.t === 'presence' && !m.present[1 - moverSeat]);
    clock += 5000; mover.send({ t: 'act', action: randomAction(wa.state) });
    const u = (await mover.next((m) => m.t === 'update')) as Extract<S2C, { t: 'update' }>;
    expect(u.meta.lastMove).toBe(clock);
    mover.ws.terminate(); await srv.close();

    srv = await startServer({ port: 0, host: '127.0.0.1', maxMsgPerSec: 1e9, dataDir: dir, now: () => clock });
    const o2 = client(srv.port, room, otherToken); await o2.open;
    const w2 = (await o2.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>;
    expect(w2.seat).toBe(1 - moverSeat); expect(w2.meta.cancelled).toBe(false);
    expect(w2.state).toEqual(u.state); // the move survived the restart
    clock += EXPIRE_MS + 1000; srv.sweepNow();
    expect((await o2.next((m) => m.t === 'cancelled')).t).toBe('cancelled');
    o2.send({ t: 'act', action: { type: 'roll' } });
    expect(((await o2.next((m) => m.t === 'err')) as Extract<S2C, { t: 'err' }>).msg).toMatch(/cancelled/i);
    o2.ws.terminate(); await srv.close();
  });

  it('binds seats to signed-in accounts, lets an account take its seat from a new device, and reports to the hub', async () => {
    const SECRET = 'test-secret'; const events: GameEvent[] = [];
    const srv = await startServer({ port: 0, host: '127.0.0.1', maxMsgPerSec: 1e9, dataDir: tmp(), geeb: { secret: SECRET, publicUrl: 'https://cabins.example', send: (e) => events.push(e) } });
    const as = (sub: string, name: string) => ({ cookie: `${COOKIE}=${signSession(SECRET, { sub, name })}` });
    const room = 'acct1234room';
    const ann = client(srv.port, room, undefined, as('g:1', 'Ann')); await ann.open;
    const wa = (await ann.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>;
    expect(wa.seat).toBe(0); expect(wa.account).toEqual({ name: 'Ann' });
    expect(events.at(-1)).toMatchObject({ game: 'cabins', room, status: 'waiting', turns: [], url: `https://cabins.example/#/g/${room}` });
    const bob = client(srv.port, room, undefined, as('g:2', 'Bob')); await bob.open;
    expect(((await bob.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>).seat).toBe(1);
    expect(events.at(-1)).toMatchObject({ status: 'active', turns: [wa.state.current], players: [{ sub: 'g:1', name: 'Ann' }, { sub: 'g:2', name: 'Bob' }] });
    const closed = new Promise<number>((r) => ann.ws.on('close', (code) => r(code)));
    const phone = client(srv.port, room, undefined, as('g:1', 'Ann')); await phone.open;
    expect(((await phone.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>).seat).toBe(0);
    expect(await closed).toBe(4000);
    const guest = client(srv.port, room); await guest.open; expect((await guest.next()).t).toBe('full');
    const evil = client(srv.port, room, undefined, { ...as('g:1', 'Ann'), origin: 'https://other.geeb.us' }); await evil.open; expect((await evil.next()).t).toBe('full');
    [phone, bob, guest, evil].forEach((c) => c.ws.close()); await srv.close();
  });

  it('lets a guest seat be claimed by signing in on the same browser (token + account)', async () => {
    const SECRET = 'test-secret'; const events: GameEvent[] = [];
    const srv = await startServer({ port: 0, host: '127.0.0.1', maxMsgPerSec: 1e9, dataDir: tmp(), geeb: { secret: SECRET, send: (e) => events.push(e) } });
    const room = 'claim123room';
    const g = client(srv.port, room); await g.open;
    const wg = (await g.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>;
    expect(wg.account).toBeNull(); expect(events).toHaveLength(0);
    g.ws.close();
    const back = client(srv.port, room, wg.token, { cookie: `${COOKIE}=${signSession(SECRET, { sub: 'g:9', name: 'Cy' })}` }); await back.open;
    const wb = (await back.next((m) => m.t === 'welcome')) as Extract<S2C, { t: 'welcome' }>;
    expect(wb.seat).toBe(0); expect(wb.account).toEqual({ name: 'Cy' });
    expect(events.at(-1)!.players[0]).toEqual({ sub: 'g:9', name: 'Cy' });
    back.ws.close(); await srv.close();
  });

  it('reports the winners and scores to the hub when a signed-in game ends', async () => {
    const SECRET = 'test-secret'; const events: GameEvent[] = [];
    const srv = await startServer({ port: 0, host: '127.0.0.1', maxMsgPerSec: 1e9, dataDir: tmp(), geeb: { secret: SECRET, send: (e) => events.push(e) } });
    const as = (sub: string, name: string) => ({ cookie: `${COOKIE}=${signSession(SECRET, { sub, name })}` });
    const room = 'result12room';
    const a = client(srv.port, room, undefined, as('g:1', 'Ann')); await a.open; await a.next((m) => m.t === 'welcome');
    const b = client(srv.port, room, undefined, as('g:2', 'Bob')); await b.open; await b.next((m) => m.t === 'welcome');
    const seats = [a, b]; let steps = 0;
    while (srv.rooms.get(room)!.state.phase !== 'over' && steps++ < 4000) {
      const st = srv.rooms.get(room)!.state; seats[st.current].send({ t: 'act', action: randomAction(st) }); await a.next((m) => m.t === 'update'); await b.next((m) => m.t === 'update');
    }
    const last = events.at(-1)!; const st = srv.rooms.get(room)!.state;
    expect(last.status).toBe('over'); expect(last.result).toEqual({ winners: st.winners, scores: [st.scores![0].total, st.scores![1].total] });
    a.ws.close(); b.ws.close(); await srv.close();
  }, 30000);
});
