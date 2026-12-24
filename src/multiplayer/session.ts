/**
 * The browser side of a shared drive (#48), opened with `?mp` in the page address and served by the multiplayer
 * authority (`npm run server:mp`). Before the game starts it signs the player in (or registers them with the
 * world's invite), opens the game connection on the same origin, and waits for the welcome. The login cookie is
 * HttpOnly: this page never sees it, and nothing here is stored in the browser.
 *
 * The form is deliberately plain, a stand-in until the UI designs the sign-in screen.
 */
import type { DriverState } from '../sim/sim';
import { NetClient } from './client';
import { PROTOCOL, type ClientMsg, type ServerMsg, type Welcome } from './protocol';

export interface MpSession {
  welcome: Welcome;
  ws: WebSocket;
  client: NetClient | null;
  /** why the connection ended, once it has */
  ended: string | null;
}

let session: MpSession | null = null;
/** the game's client once it exists, and what arrived for it before then */
let live: NetClient | null = null;
const early: { msg: ServerMsg; bytes: number }[] = [];

/** whether this page was opened for a shared drive */
export function mpRequested(loc: Location = window.location): boolean {
  return new URLSearchParams(loc.search).has('mp');
}

/** the shared drive this page is in, if any */
export function mpSession(): MpSession | null { return session; }

const WHY: Record<string, string> = {
  replaced: 'You signed in from another window.',
  timeout: 'The connection went quiet for too long.',
  full: 'The world is full right now.',
  protocol: 'This game and the server disagree; reload the page.',
  'signed-out': 'You signed out.',
  shutdown: 'The server is restarting.',
};

/** sign in and connect; resolves once the server's welcome has arrived */
export async function startSession(): Promise<MpSession> {
  const form = signInForm();
  for (;;) {
    const ok = (await fetch('/api/me', { credentials: 'same-origin' }).catch(() => null))?.ok;
    if (!ok) await form.submitted();
    try {
      const s = await openConnection();
      form.remove();
      session = s;
      return s;
    } catch (err) {
      form.error((err as Error).message);
      await form.submitted();
    }
  }
}

function openConnection(): Promise<MpSession> {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let welcomed = false;
    const s: MpSession = { welcome: null as unknown as Welcome, ws, client: null, ended: null };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let msg: ServerMsg;
      try { msg = JSON.parse(ev.data) as ServerMsg; } catch { return; }
      if (!welcomed) {
        if (msg.t === 'welcome') {
          if (msg.v !== PROTOCOL) { ws.close(); reject(new Error('This page is out of date: reload it.')); return; }
          welcomed = true; s.welcome = msg; resolve(s);
        } else if (msg.t === 'bye') reject(new Error(WHY[msg.why] ?? 'The server turned the connection away.'));
        return;
      }
      // what arrives between the welcome and the game making its client waits for it
      if (live) live.receive(msg, ev.data.length);
      else if (early.length < 400) early.push({ msg, bytes: ev.data.length });
    };
    ws.onclose = (ev) => {
      const why = WHY[ev.reason] ?? (welcomed ? 'The connection to the server was lost.' : 'Could not reach the game server.');
      s.ended = why;
      if (live && !live.closed) live.closed = ev.reason || 'closed';
      if (!welcomed) reject(new Error(why));
    };
  });
}

/** the client for this page's shared drive, made once the game world is being built */
export function createClient(st: DriverState): NetClient {
  const s = session;
  if (!s) throw new Error('no shared drive');
  const send = (m: ClientMsg) => { if (s.ws.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify(m)); };
  const client = new NetClient(s.welcome, { send }, st);
  s.client = live = client;
  for (const m of early.splice(0)) client.receive(m.msg, m.bytes);
  return client;
}

/** a plain sign-in and registration form over the page, until the game has connected */
function signInForm() {
  const box = document.createElement('div');
  box.id = 'mp-signin';
  box.style.cssText = 'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;background:#070b1c;z-index:10;font:16px system-ui,sans-serif;color:#e6eeff';
  box.innerHTML = `
    <form style="display:flex;flex-direction:column;gap:10px;min-width:280px;padding:24px;background:#101a3c;border:1px solid #2c3e7a;border-radius:10px">
      <strong style="font-size:20px">Space Truckers 2 — shared drive</strong>
      <label>Driver name <input name="name" autocomplete="username" required minlength="3" maxlength="20" style="width:100%"></label>
      <label>Password <input name="password" type="password" autocomplete="current-password" required minlength="10" style="width:100%"></label>
      <label>Invite code (first time only) <input name="invite" autocomplete="off" style="width:100%"></label>
      <button name="signin" type="submit">Sign in</button>
      <button name="register" type="submit">Register with invite</button>
      <output name="msg" style="color:#ffb4a0;min-height:1.2em"></output>
    </form>`;
  document.body.appendChild(box);
  const form = box.querySelector('form')!;
  const msg = form.elements.namedItem('msg') as HTMLOutputElement;
  let waiting: (() => void) | null = null, signedIn = false;
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const which = ((ev as SubmitEvent).submitter as HTMLButtonElement | null)?.name === 'register' ? 'register' : 'signin';
    const data = Object.fromEntries(new FormData(form)) as Record<string, string>;
    const body = which === 'register' ? { name: data.name, password: data.password, invite: data.invite } : { name: data.name, password: data.password };
    msg.value = '…';
    const res = await fetch(`/api/${which}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    if (!res) { msg.value = 'Could not reach the game server.'; return; }
    if (!res.ok) { const e = await res.json().catch(() => ({})) as { message?: string; error?: string }; msg.value = e.message ?? e.error ?? `Refused (${res.status})`; return; }
    msg.value = 'Connecting…';
    signedIn = true;
    waiting?.();
  });
  return {
    /** resolves once the player has signed in or registered (at once if they already have, since the last call) */
    submitted: () => new Promise<void>((resolve) => {
      if (signedIn) { signedIn = false; resolve(); return; }
      waiting = () => { signedIn = false; waiting = null; resolve(); };
    }),
    error: (text: string) => { msg.value = text; },
    remove: () => box.remove(),
  };
}
