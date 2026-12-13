// Browser-side helpers shared by the games: seat-transfer links, "sign in" link, and the "Next game" lookup. No dependencies.
export interface NextInfo { count: number; next: { title: string; url: string; opponent: string } | null }

export const ROOM_HASH = /^#\/g\/([a-z0-9]{8,24})(?:\/s\/([a-f0-9]{32}))?$/;
/** `#/g/<room>` or `#/g/<room>/s/<seat token>` (a private link that moves your seat to this browser). */
export function parseRoomHash(hash: string): { room: string; token?: string } | null {
  const m = hash.match(ROOM_HASH); return m ? { room: m[1], token: m[2] } : null;
}
export const seatLink = (base: string, room: string, token: string) => `${base}#/g/${room}/s/${token}`;
export const signInUrl = (hub: string, returnTo: string) => `${hub.replace(/\/$/, '')}/auth/login?return=${encodeURIComponent(returnTo)}`;

/** Ask the hub which other game is waiting on this player. Resolves null when the hub is unreachable or the player is not signed in. */
export async function fetchNext(hub: string, game: string, room: string): Promise<NextInfo | null> {
  try {
    const r = await fetch(`${hub.replace(/\/$/, '')}/api/next?exclude=${encodeURIComponent(game + '|' + room)}`, { credentials: 'include' });
    return r.ok ? ((await r.json()) as NextInfo) : null;
  } catch { return null; }
}
