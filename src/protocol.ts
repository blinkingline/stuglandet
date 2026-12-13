import type { Action, GameState, Player } from './engine';

export const EXPIRE_MS = 7 * 24 * 3600 * 1000; // a game with no move for 7 days is cancelled

export interface Meta { lastMove: number; cancelled: boolean; expiresAt: number }

export type C2S =
  | { t: 'hello'; room: string; token?: string }
  | { t: 'act'; action: Action }
  | { t: 'rematch' };

export type S2C =
  | { t: 'welcome'; seat: Player; token: string; state: GameState; present: [boolean, boolean]; joined: [boolean, boolean]; meta: Meta; account: { name: string } | null }
  | { t: 'presence'; present: [boolean, boolean]; joined: [boolean, boolean] }
  | { t: 'update'; action: Action; state: GameState; meta: Meta }
  | { t: 'reset'; state: GameState; meta: Meta }
  | { t: 'cancelled'; meta: Meta }
  | { t: 'rematch'; from: Player }
  | { t: 'full' }
  | { t: 'err'; msg: string };

export const ROOM_RE = /^[a-z0-9]{8,24}$/;
