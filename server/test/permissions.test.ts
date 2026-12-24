/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Who may do what, over HTTP, with no SSH server: every route behind a guard, users kept out of each
 * other's hosts and keys, the perimeter checks. ctx.ssh is stubbed, so nothing here ever connects.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';
import { Hosts, Passkeys, Users, type UserRow } from '../src/db/models.js';
import { checkPasswordPolicy, hashPassword } from '../src/security/password.js';
import { SessionStore } from '../src/auth/sessions.js';
import { sha256 } from '../src/security/crypto.js';
import { TtlMap } from '../src/security/throttle.js';
import { generateTotpSecret, totp } from '../src/security/totp.js';

const ORIGIN = 'https://webssh.example.com';
const COOKIE = '__Host-webssh_sid';
const PASSWORD = 'Correct-Horse-Battery-9';

const dirs: string[] = [];
async function start(env: Record<string, string> = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webssh-perm-'));
  dirs.push(dataDir);
  const config = loadConfig({ NODE_ENV: 'test', DATA_DIR: dataDir, PUBLIC_URL: ORIGIN, SETUP_TOKEN: 'setup-token-for-tests', TLDR_ENABLED: 'false', ...env });
  return buildApp(config, { logger: false, webDist: '/nonexistent' });
}

/** Every route the server registers, read from the source: a new one is covered the day it is written. */
const srcDir = fileURLToPath(new URL('../src/', import.meta.url));
const ROUTES = ['app.ts', ...fs.readdirSync(path.join(srcDir, 'routes')).map((f) => `routes/${f}`)].flatMap((f) =>
  [...fs.readFileSync(path.join(srcDir, f), 'utf8').matchAll(/\bapp\.(get|post|put|patch|delete)\('(\/(?:api|healthz)[^']*)'/g)].map((m) => ({
    method: m[1].toUpperCase() as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: m[2],
  })),
);
const PUBLIC = [
  'GET /healthz',
  'GET /api/auth/state',
  'POST /api/auth/setup',
  'POST /api/auth/login',
  'POST /api/auth/logout',
  'POST /api/auth/passkey/options',
  'POST /api/auth/passkey/verify',
];
const nameOf = (r: { method: string; url: string }) => `${r.method} ${r.url}`;
const guarded = ROUTES.filter((r) => !PUBLIC.includes(nameOf(r)));
const mfaStep = (r: { url: string }) => r.url.startsWith('/api/auth/mfa/');
const fill = (url: string, id = 'x') => url.replace(/:(id|hostId)\b/, id).replace(/:\w+/g, 'x');

describe('permissions', () => {
  let app: FastifyInstance;
  let ctx: AppContext;
  let admin: UserRow;
  let ana: UserRow;
  let bia: UserRow;
  const ran: string[] = [];
  let ipSeq = 0;

  const signIn = (u: UserRow, stage: 'full' | 'mfa' = 'full') => {
    const { token, session } = ctx.sessions.create(u.id, stage, {});
    return { cookie: `${COOKIE}=${token}`, csrf: session.csrf, session, token };
  };
  type As = { cookie: string; csrf: string } | null;
  async function call(as: As, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
    // A new client address each time: the per-IP rate limits are not what is being tested.
    ipSeq++;
    const res = await app.inject({
      method: method as 'GET',
      url,
      remoteAddress: `198.18.${ipSeq >> 8}.${ipSeq & 255}`,
      headers: { origin: ORIGIN, ...(as ? { cookie: as.cookie, 'x-csrf-token': as.csrf } : {}), ...headers },
      ...(method === 'GET' ? {} : { payload: (body ?? {}) as object }),
    });
    let json: any = null;
    try {
      json = res.json();
    } catch {
      /* not json */
    }
    return { status: res.statusCode, json, headers: res.headers, text: res.body };
  }
  const host = (over: Record<string, unknown> = {}) => ({ name: 'nas', hostname: '192.0.2.10', username: 'root', authType: 'password', password: 'segredo-do-host', ...over });

  beforeAll(async () => {
    ({ app, ctx } = await start());
    const passwordHash = await hashPassword(PASSWORD);
    const make = (username: string, role: 'admin' | 'user') => {
      const u = Users.create(ctx.db, { username, passwordHash, role });
      Users.update(ctx.db, u.id, { totp_enabled: 1 });
      return Users.byId(ctx.db, u.id)!;
    };
    admin = make('chefe', 'admin');
    ana = make('ana', 'user');
    bia = make('bia', 'user');
    ctx.settings.save({ ...ctx.settings.get(), allowUserHosts: true });
    vi.spyOn(ctx.ssh, 'run').mockImplementation(async (_u, _h, command) => {
      ran.push(command);
      return { code: 0, stdout: '', stderr: '', truncated: false, durationMs: 1 } as any;
    });
    vi.spyOn(ctx.ssh, 'lease').mockImplementation(async () => {
      ran.push('lease');
      throw new Error('no SSH in this suite');
    });
  });
  beforeEach(() => void (ran.length = 0));
  afterAll(async () => {
    await app?.close();
    ctx?.db.close();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  describe('every route has a guard', () => {
    it('the list read from the source is the real one', () => {
      expect(ROUTES.length).toBeGreaterThan(75);
      for (const r of ROUTES) expect(app.hasRoute({ method: r.method, url: r.url }), nameOf(r)).toBe(true);
      for (const p of PUBLIC) expect(ROUTES.map(nameOf)).toContain(p);
    });

    it('signed out: 401 everywhere but the sign-in routes', async () => {
      for (const r of guarded) expect((await call(null, r.method, fill(r.url))).status, nameOf(r)).toBe(401);
    });

    it('password accepted but 2FA pending: still signed out, except for the second step', async () => {
      const half = signIn(ana, 'mfa');
      for (const r of guarded.filter((x) => !mfaStep(x))) expect((await call(half, r.method, fill(r.url))).status, nameOf(r)).toBe(401);
      const full = signIn(ana);
      for (const r of guarded.filter(mfaStep)) expect((await call(full, r.method, fill(r.url))).status, nameOf(r)).toBe(401);
    });

    it('a state change without the CSRF token is refused', async () => {
      const s = signIn(admin);
      for (const r of guarded.filter((x) => x.method !== 'GET' && !mfaStep(x))) {
        for (const csrf of ['', 'x'.repeat(s.csrf.length)]) {
          const res = await call({ cookie: s.cookie, csrf }, r.method, fill(r.url));
          expect([res.status, res.json?.error], nameOf(r)).toEqual([403, 'CSRF token missing or invalid']);
        }
      }
      expect((await call({ cookie: s.cookie, csrf: '' }, 'POST', '/api/auth/logout')).status).toBe(403);
      expect((await call(s, 'GET', '/api/me')).status).toBe(200);
    });

    it('without a second factor, or with a temporary password, only the account routes answer', async () => {
      const app2 = guarded.filter((x) => !mfaStep(x) && !x.url.startsWith('/api/me'));
      const s = signIn(ana);
      for (const [fields, code] of [
        [{ totp_enabled: 0 }, 'MFA_SETUP_REQUIRED'],
        [{ totp_enabled: 1, must_change_password: 1 }, 'PASSWORD_CHANGE_REQUIRED'],
      ] as const) {
        Users.update(ctx.db, ana.id, fields);
        for (const r of app2) expect((await call(s, r.method, fill(r.url))).json?.code, nameOf(r)).toBe(code);
        expect((await call(s, 'GET', '/api/me')).status).toBe(200);
      }
      Users.update(ctx.db, ana.id, { must_change_password: 0 });
    });

    it('/api/admin answers administrators only', async () => {
      const s = signIn(ana);
      const routes = guarded.filter((x) => x.url.startsWith('/api/admin'));
      expect(routes.length).toBeGreaterThan(10);
      for (const r of routes) {
        const res = await call(s, r.method, fill(r.url, ana.id));
        expect([res.status, res.json?.error], nameOf(r)).toEqual([403, 'Admin only']);
      }
    });
  });

  describe("another user's things", () => {
    let hostId: string;
    let keyId: string;
    beforeAll(async () => {
      const s = signIn(ana);
      keyId = (await call(s, 'POST', '/api/keys/generate', { name: 'k' })).json.id;
      hostId = (await call(s, 'POST', '/api/hosts', host({ macAddress: 'aa:bb:cc:dd:ee:ff' }))).json.id;
      expect(keyId && hostId).toBeTruthy();
    });

    it("someone else's private host does not exist, on any host route", async () => {
      const s = signIn(bia);
      expect((await call(s, 'GET', '/api/hosts')).json).toEqual([]);
      expect((await call(s, 'GET', '/api/hosts/export')).json).toEqual([]);
      const routes = guarded.filter((r) => /^\/api\/(hosts\/:id|sftp\/:hostId)/.test(r.url));
      expect(routes.length).toBeGreaterThan(25);
      const body = { ...host(), favorite: true, command: 'id', action: 'reboot', path: '/x', from: '/x', to: '/y', content: '', mode: '644', paths: ['/x'] };
      for (const r of routes) {
        const url = fill(r.url, hostId) + (r.url.startsWith('/api/sftp') ? '?path=/x' : '');
        const res = await call(s, r.method, url, body);
        // Uploads look at the content type first.
        if (r.url.endsWith('/upload')) expect(res.status, nameOf(r)).toBe(400);
        else expect([403, 404], `${nameOf(r)} → ${res.status} ${res.text}`).toContain(res.status);
      }
      expect(ran).toEqual([]);
      const h = Hosts.byId(ctx.db, hostId)!;
      expect([h.name, h.favorite, h.password_enc !== null]).toEqual(['nas', 0, true]);
      expect(() => ctx.terminals.create(bia, hostId, 80, 24)).toThrow(/not found/i);
    });

    it("someone else's key can't be used, renamed, installed or deleted", async () => {
      const s = signIn(bia);
      expect((await call(s, 'GET', '/api/keys')).json).toEqual([]);
      expect((await call(s, 'PATCH', `/api/keys/${keyId}`, { name: 'minha' })).status).toBe(404);
      expect((await call(s, 'DELETE', `/api/keys/${keyId}`)).status).toBe(404);
      expect((await call(s, 'POST', '/api/hosts', host({ authType: 'key', keyId }))).status).toBe(400);
      expect((await call(s, 'POST', '/api/hosts/import', { config: 'Host a\n', keyId })).status).toBe(400);
      const own = (await call(s, 'POST', '/api/hosts', host({ name: 'meu' }))).json.id;
      const install = await call(s, 'POST', `/api/keys/${keyId}/install`, { hostId: own });
      expect([install.status, install.json.error]).toEqual([404, 'Key not found']);
      const k = (await call(s, 'POST', '/api/keys/generate', { name: 'b' })).json.id;
      const other = await call(s, 'POST', `/api/keys/${k}/install`, { hostId });
      expect([other.status, other.json.error]).toEqual([404, 'Host not found']);
      expect((await call(s, 'PUT', `/api/hosts/${own}`, host({ name: 'meu', jumpHostId: hostId }))).status).toBe(400);
      expect(ran).toEqual([]);
      expect((await call(signIn(ana), 'GET', '/api/keys')).json.map((x: any) => x.name)).toEqual(['k']);
    });

    it('a shared host can be used by everyone, and changed by its owner or an admin only', async () => {
      const shared = (await call(signIn(admin), 'POST', '/api/hosts', host({ name: 'comum', shared: true }))).json.id;
      const s = signIn(bia);
      const seen = (await call(s, 'GET', '/api/hosts')).json.find((h: any) => h.id === shared);
      expect([seen.owned, seen.hasPassword]).toEqual([false, true]);
      expect((await call(s, 'POST', `/api/hosts/${shared}/exec`, { command: 'uptime' })).status).toBe(200);
      expect(ran).toEqual(['uptime']);
      expect((await call(s, 'PUT', `/api/hosts/${shared}`, host())).status).toBe(403);
      expect((await call(s, 'DELETE', `/api/hosts/${shared}`)).status).toBe(403);
      expect((await call(s, 'POST', `/api/hosts/${shared}/reset-hostkey`)).status).toBe(403);
      expect((await call(s, 'GET', '/api/hosts')).text).not.toContain('segredo-do-host');
      expect((await call(s, 'GET', '/api/hosts/export')).json.map((h: any) => h.name)).not.toContain('comum');
    });

    it('only an admin can share, and an admin edit does not share a private host', async () => {
      const s = signIn(bia);
      const h = (await call(s, 'POST', '/api/hosts', host({ name: 'quase', shared: true }))).json;
      expect(h.shared).toBe(false);
      expect((await call(signIn(admin), 'PUT', `/api/hosts/${h.id}`, host({ name: 'quase', shared: true }))).json.shared).toBe(false);
      const sn = { name: 'x', command: 'id', shared: true };
      const mine = (await call(s, 'POST', '/api/snippets', sn)).json;
      expect(mine.shared).toBe(false);
      expect((await call(s, 'PUT', `/api/snippets/${mine.id}`, sn)).json.shared).toBe(false);
      // A shared snippet runs on everyone's servers: nobody but its owner may rewrite it.
      const common = (await call(signIn(admin), 'POST', '/api/snippets', sn)).json;
      expect((await call(s, 'GET', '/api/snippets')).json).toHaveLength(2);
      expect((await call(s, 'PUT', `/api/snippets/${common.id}`, { ...sn, command: 'evil' })).status).toBe(404);
      expect((await call(s, 'DELETE', `/api/snippets/${common.id}`)).status).toBe(404);
      expect((await call(signIn(ana), 'GET', '/api/snippets')).json).toHaveLength(1);
    });

    it('with allowUserHosts off, only administrators add hosts', async () => {
      const before = ctx.settings.get();
      ctx.settings.save({ ...before, allowUserHosts: false });
      expect((await call(signIn(bia), 'POST', '/api/hosts', host())).status).toBe(403);
      expect((await call(signIn(bia), 'POST', '/api/hosts/import', { config: 'Host a\n' })).status).toBe(403);
      expect((await call(signIn(admin), 'POST', '/api/hosts', host({ name: 'do-admin' }))).status).toBe(200);
      ctx.settings.save(before);
    });

    it('a jump-host chain cannot loop', async () => {
      const s = signIn(bia);
      const a = (await call(s, 'POST', '/api/hosts', host({ name: 'a' }))).json.id;
      const b = (await call(s, 'POST', '/api/hosts', host({ name: 'b', jumpHostId: a }))).json.id;
      expect((await call(s, 'PUT', `/api/hosts/${a}`, host({ name: 'a', jumpHostId: a }))).status).toBe(400);
      expect((await call(s, 'PUT', `/api/hosts/${a}`, host({ name: 'a', jumpHostId: b }))).status).toBe(400);
    });

    it("recordings: the owner's, or an admin's with a trace in the audit log", async () => {
      const rec = ctx.recorder.start({ userId: ana.id, hostId, hostName: 'nas', sessionId: 's', cols: 80, rows: 24, title: 't' });
      const s = signIn(ana);
      const url = `/api/recordings/${rec.id}`;
      expect((await call(s, 'DELETE', url)).status).toBe(403); // still recording
      rec.end();
      await vi.waitFor(() => expect(ctx.recorder.get(rec.id)!.ended_at).not.toBeNull(), 10_000);
      expect((await call(signIn(bia), 'GET', url)).status).toBe(403);
      expect((await call(signIn(bia), 'DELETE', url)).status).toBe(403);
      expect((await call(signIn(bia), 'GET', '/api/recordings?all=1')).json).toEqual([]);
      expect((await call(signIn(admin), 'GET', '/api/recordings?all=1')).json).toHaveLength(1);
      expect((await call(signIn(admin), 'GET', url)).status).toBe(200);
      expect(ctx.audit.query({ action: 'recording.view' } as any)).toMatchObject({ length: 1 });
      expect((await call(s, 'DELETE', url)).status).toBe(200);
      expect(fs.existsSync(ctx.recorder.file(rec.id))).toBe(false);
    });

    it("someone else's sign-ins and passkeys are out of reach", async () => {
      const a = signIn(ana);
      Passkeys.create(ctx.db, { id: 'pk-ana', userId: ana.id, publicKey: new Uint8Array(1), counter: 0, name: 'p' });
      const s = signIn(bia);
      expect((await call(s, 'DELETE', `/api/me/sessions/${a.session.id.slice(0, 16)}`)).status).toBe(404);
      expect((await call(s, 'PATCH', '/api/me/passkeys/pk-ana', { name: 'x' })).status).toBe(404);
      expect((await call(s, 'DELETE', '/api/me/passkeys/pk-ana')).status).toBe(404);
      expect((await call(a, 'GET', '/api/me/passkeys')).json).toHaveLength(1);
      // Too short an id could match the wrong sign-in.
      expect((await call(a, 'DELETE', `/api/me/sessions/${a.session.id.slice(0, 4)}`)).status).toBe(404);
      expect((await call(a, 'DELETE', `/api/me/sessions/${a.session.id.slice(0, 16)}`)).status).toBe(200);
      expect((await call(a, 'GET', '/api/me')).status).toBe(401);
    });
  });

  it("someone else's terminal can be neither closed nor attached to", async () => {
    const theirs = { userId: ana.id, status: 'open', host: { name: 'nas' }, close: vi.fn(), attach: vi.fn(), detach: vi.fn() };
    const spy = vi.spyOn(ctx.terminals, 'get').mockReturnValue(theirs as any);
    const s = signIn(bia);
    expect((await call(s, 'DELETE', '/api/terminals/t')).status).toBe(404);
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const ws = new WebSocket(`${base.replace('http', 'ws')}/api/terminal/ws`, { headers: { origin: ORIGIN, cookie: s.cookie } });
    const reply = new Promise<any>((resolve) => ws.once('message', (d) => resolve(JSON.parse(d.toString()))));
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    ws.send(JSON.stringify({ type: 'attach', sessionId: 't' }));
    expect((await reply).code).toBe('NOT_FOUND');
    ws.terminate();
    expect([theirs.close.mock.calls.length, theirs.attach.mock.calls.length]).toEqual([0, 0]);
    expect((await call(signIn(ana), 'DELETE', '/api/terminals/t')).status).toBe(200);
    spy.mockRestore();
  });

  describe('host keys', () => {
    it('testing a host trusts only the fingerprint the user was shown', async () => {
      const s = signIn(ana);
      const id = (await call(s, 'POST', '/api/hosts', host({ name: 'tofu' }))).json.id;
      const answers: boolean[] = [];
      vi.mocked(ctx.ssh.lease).mockImplementation(async (_u, _h, i) => {
        answers.push(await i!.confirmHostKey({ fingerprint: 'SHA256:real', keyType: 'ed25519' } as any));
        throw new Error('no SSH in this suite');
      });
      for (const body of [{}, { trustFingerprint: 'SHA256:outra' }, { trustFingerprint: 'SHA256:real' }]) {
        expect((await call(s, 'POST', `/api/hosts/${id}/test`, body)).json.hostKey.fingerprint).toBe('SHA256:real');
      }
      expect(answers).toEqual([false, false, true]);
    });

    it('a host that moves to another address loses its pinned key; a rename does not', async () => {
      const s = signIn(ana);
      const id = (await call(s, 'POST', '/api/hosts', host({ name: 'muda' }))).json.id;
      Hosts.setHostKey(ctx.db, id, 'ed25519', 'SHA256:real');
      await call(s, 'PUT', `/api/hosts/${id}`, host({ name: 'mudou' }));
      expect(Hosts.byId(ctx.db, id)!.host_key_fp).toBe('SHA256:real');
      await call(s, 'PUT', `/api/hosts/${id}`, host({ name: 'mudou', port: 2222 }));
      expect(Hosts.byId(ctx.db, id)!.host_key_fp).toBeNull();
    });

    it("an admin who redirects someone else's host does not take the saved password along", async () => {
      const id = (await call(signIn(ana), 'POST', '/api/hosts', host({ name: 'desvio' }))).json.id;
      const { password: _, ...moved } = host({ name: 'desvio', hostname: '192.0.2.66' });
      expect((await call(signIn(admin), 'PUT', `/api/hosts/${id}`, moved)).status).toBe(200);
      expect(Hosts.byId(ctx.db, id)!.password_enc).toBeNull();
    });
  });

  describe('commands', () => {
    it('names from the URL never reach the shell unless they look like names', async () => {
      const s = signIn(ana);
      const id = (await call(s, 'POST', '/api/hosts', host({ name: 'cmd' }))).json.id;
      const bad = ['a;id', '$(id)', '-v', "a'b", 'a b'].map(encodeURIComponent);
      for (const n of bad) {
        for (const [m, u] of [
          ['POST', `docker/${n}/stop`],
          ['GET', `docker/${n}/logs`],
          ['POST', `services/${n}.service/stop`],
          ['GET', `services/${n}.service/logs`],
        ]) {
          // systemd really has units that start with a dash; quoting and the .service suffix cover those.
          if (n === '-v' && u.startsWith('services')) continue;
          expect((await call(s, m, `/api/hosts/${id}/${u}`)).status, u).toBe(400);
        }
      }
      expect((await call(s, 'POST', `/api/hosts/${id}/docker/web/rm`)).status).toBe(400);
      expect((await call(s, 'POST', `/api/hosts/${id}/services/ssh.service/mask`)).status).toBe(400);
      expect(ran).toEqual([]);
      expect((await call(s, 'POST', `/api/hosts/${id}/docker/web/stop`)).status).toBe(200);
      expect(ran).toEqual(["docker stop 'web'"]);
    });

    it('a destructive command needs the confirmation, whoever proposes it', async () => {
      const s = signIn(ana);
      const id = (await call(s, 'POST', '/api/hosts', host({ name: 'cmd2' }))).json.id;
      for (const source of ['user', 'ai', 'snippet']) {
        const r = await call(s, 'POST', `/api/hosts/${id}/exec`, { command: 'rm -rf /', source });
        expect([r.status, r.json.code]).toEqual([428, 'CONFIRM_DANGEROUS']);
      }
      expect(ran).toEqual([]);
    });
  });

  describe('administration', () => {
    it('the last admin stays, and nobody locks themselves out', async () => {
      const s = signIn(admin);
      for (const body of [{ disabled: true }, { role: 'user' }]) expect((await call(s, 'PATCH', `/api/admin/users/${admin.id}`, body)).status).toBe(400);
      expect((await call(s, 'DELETE', `/api/admin/users/${admin.id}`)).status).toBe(400);
      expect(Users.adminCount(ctx.db)).toBe(1);
      // Not even with another admin around.
      const other = Users.create(ctx.db, { username: 'reserva', passwordHash: 'x', role: 'admin' });
      for (const body of [{ disabled: true }, { role: 'user' }]) expect((await call(s, 'PATCH', `/api/admin/users/${admin.id}`, body)).status).toBe(400);
      expect((await call(s, 'DELETE', `/api/admin/users/${admin.id}`)).status).toBe(400);
      expect((await call(s, 'DELETE', `/api/admin/users/${other.id}`)).status).toBe(200);
    });

    it('disabling, resetting the password or the 2FA ends the open sign-ins', async () => {
      const s = signIn(admin);
      const u = `/api/admin/users/${bia.id}`;
      let b = signIn(bia);
      expect((await call(s, 'POST', `${u}/reset-2fa`)).status).toBe(200);
      expect((await call(b, 'GET', '/api/me')).status).toBe(401);
      expect(Users.byId(ctx.db, bia.id)!.totp_enabled).toBe(0);
      b = signIn(bia);
      expect((await call(s, 'POST', `${u}/reset-password`, { password: 'curta' })).status).toBe(400);
      expect((await call(b, 'GET', '/api/me')).status).toBe(200);
      expect((await call(s, 'POST', `${u}/reset-password`, { password: 'Another-Battery-7' })).status).toBe(200);
      expect((await call(b, 'GET', '/api/me')).status).toBe(401);
      expect(Users.byId(ctx.db, bia.id)!.must_change_password).toBe(1);
      b = signIn(bia);
      expect((await call(s, 'PATCH', u, { disabled: true })).status).toBe(200);
      expect(ctx.sessions.listForUser(bia.id)).toEqual([]);
      expect((await call(b, 'GET', '/api/me')).status).toBe(401);
      // A sign-in that slipped through (or came from a restored backup) is worth nothing either.
      expect((await call(signIn(bia), 'GET', '/api/me')).status).toBe(401);
      expect((await call(null, 'POST', '/api/auth/login', { username: 'bia', password: 'Another-Battery-7' })).status).toBe(401);
      Users.update(ctx.db, bia.id, { disabled: 0, must_change_password: 0, totp_enabled: 1, failed_attempts: 0 });
    });

    it('a new account starts with a temporary password', async () => {
      const r = await call(signIn(admin), 'POST', '/api/admin/users', { username: 'caio', password: 'Another-Battery-7', role: 'user' });
      expect(r.status).toBe(200);
      expect(Users.byUsername(ctx.db, 'caio')!.must_change_password).toBe(1);
      expect(r.text).not.toMatch(/scrypt|password_hash/);
      expect((await call(signIn(admin), 'POST', '/api/admin/users', { username: 'CAIO', password: 'Another-Battery-7', role: 'user' })).status).toBe(409);
    });
  });

  describe('the account', () => {
    it('changing the password signs the other devices out, not this one', async () => {
      const [here, there] = [signIn(ana), signIn(ana)];
      const same = await call(here, 'POST', '/api/me/password', { current: PASSWORD, next: PASSWORD });
      expect(same.status).toBe(400);
      expect((await call(here, 'POST', '/api/me/password', { current: PASSWORD, next: 'password123' })).status).toBe(400);
      expect((await call(here, 'POST', '/api/me/password', { current: PASSWORD, next: 'Another-Battery-7' })).status).toBe(200);
      expect((await call(there, 'GET', '/api/me')).status).toBe(401);
      expect((await call(here, 'GET', '/api/me')).status).toBe(200);
    });

    it('the only second factor cannot be removed while 2FA is required', async () => {
      const s = signIn(admin);
      expect((await call(s, 'POST', '/api/me/totp/disable', { password: PASSWORD })).status).toBe(400);
      Passkeys.create(ctx.db, { id: 'pk-adm', userId: admin.id, publicKey: new Uint8Array(1), counter: 0, name: 'p' });
      Users.update(ctx.db, admin.id, { totp_enabled: 0 });
      expect((await call(s, 'DELETE', '/api/me/passkeys/pk-adm')).status).toBe(400);
      Users.update(ctx.db, admin.id, { totp_enabled: 1 });
      expect((await call(s, 'DELETE', '/api/me/passkeys/pk-adm')).status).toBe(200);
    });

    it('a second-step code guess counts, and a locked account refuses a right recovery code', async () => {
      const code = 'abcde-fghij';
      Users.update(ctx.db, ana.id, { recovery_codes: JSON.stringify([sha256(code)]), failed_attempts: 0 });
      const s = signIn(ana, 'mfa');
      expect((await call(s, 'POST', '/api/auth/mfa/totp', { code: 'zzzzz-zzzzz' })).status).toBe(401);
      expect(Users.byId(ctx.db, ana.id)!.failed_attempts).toBe(1);
      Users.update(ctx.db, ana.id, { locked_until: Date.now() + 60_000 });
      expect((await call(s, 'POST', '/api/auth/mfa/totp', { code })).status).toBe(423);
      Users.update(ctx.db, ana.id, { locked_until: null });
      const ok = await call(s, 'POST', '/api/auth/mfa/totp', { code });
      expect(ok.status).toBe(200);
      expect(String(ok.headers['set-cookie'])).toMatch(/^__Host-webssh_sid=[^;]+;.*Path=\/; HttpOnly; Secure; SameSite=Strict/);
      // The half-signed-in cookie is replaced, not upgraded.
      expect((await call(s, 'GET', '/api/me')).status).toBe(401);
      expect((await call(signIn(ana, 'mfa'), 'POST', '/api/auth/mfa/totp', { code })).status).toBe(401); // single use
    });

    it('a TOTP code works once, and a locked account refuses the right password', async () => {
      const secret = generateTotpSecret();
      Users.update(ctx.db, ana.id, { totp_secret_enc: ctx.vault.encrypt(secret, `totp:${ana.id}`), totp_last_step: null, failed_attempts: 0 });
      const code = totp(secret, Date.now());
      expect((await call(signIn(ana, 'mfa'), 'POST', '/api/auth/mfa/totp', { code })).status).toBe(200);
      expect((await call(signIn(ana, 'mfa'), 'POST', '/api/auth/mfa/totp', { code })).status).toBe(401);
      Users.update(ctx.db, ana.id, { locked_until: Date.now() + 60_000 });
      expect((await call(null, 'POST', '/api/auth/login', { username: 'ana', password: 'Another-Battery-7' })).status).toBe(423);
      Users.update(ctx.db, ana.id, { locked_until: null, failed_attempts: 0 });
    });

    it('an old sign-in asks for the password before adding a second factor', async () => {
      const s = signIn(ana);
      ctx.db.run('UPDATE sessions SET created_at = created_at - ? WHERE id = ?', 11 * 60_000, s.session.id);
      for (const u of ['/api/me/totp/setup', '/api/me/passkeys/options']) expect((await call(s, 'POST', u)).json.code).toBe('REAUTH_REQUIRED');
    });
  });

  it('a saved AI key does not follow the assistant to another address', async () => {
    const s = signIn(admin);
    const set = (ai: object) => call(s, 'PUT', '/api/admin/settings', { ai });
    await set({ provider: 'openai', baseUrl: 'https://a.example', apiKey: 'sk-segredo' });
    await set({ model: 'm' });
    expect(ctx.settings.get().ai.apiKeyEnc).not.toBeNull();
    const r = await set({ baseUrl: 'https://b.example' });
    expect(ctx.settings.get().ai.apiKeyEnc).toBeNull();
    expect(r.text).not.toContain('sk-segredo');
  });

  it('another origin is refused, and a WebSocket must say its origin', async () => {
    const s = signIn(admin);
    expect((await call(s, 'POST', '/api/me/sessions/revoke-others', {}, { origin: 'https://evil.example' })).status).toBe(403);
    const up = await app.inject({ method: 'GET', url: '/api/terminal/ws', headers: { cookie: s.cookie, upgrade: 'websocket' } });
    expect([up.statusCode, up.json().error]).toEqual([403, 'Origin header required']);
  });

  it('20 failed sign-ins from one address block it, whatever the username', async () => {
    const from = (body: object) => app.inject({ method: 'POST', url: '/api/auth/setup', remoteAddress: '203.0.113.9', headers: { origin: ORIGIN }, payload: body });
    for (let i = 0; i < 20; i++) ctx.ipThrottle.fail('203.0.113.9');
    expect((await from({ token: 'x', username: 'zz', password: PASSWORD })).statusCode).toBe(429);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '203.0.113.9', headers: { origin: ORIGIN }, payload: { username: 'chefe', password: PASSWORD } });
    expect(login.statusCode).toBe(429);
  });

  it('an unexpected error does not describe itself to the client', async () => {
    const spy = vi.spyOn(ctx.sessions, 'listForUser').mockImplementation(() => {
      throw new Error('SQLITE_CORRUPT at /data/webssh.db');
    });
    const r = await call(signIn(admin), 'GET', '/api/me/sessions');
    spy.mockRestore();
    expect([r.status, r.json]).toEqual([500, { error: 'Internal server error' }]);
  });
});

describe('perimeter', () => {
  const at = (app: FastifyInstance, url: string, remoteAddress: string, headers = {}) => app.inject({ method: 'GET', url, remoteAddress, headers });

  it('IP_ALLOWLIST: outside it only /healthz answers, and X-Forwarded-For from a stranger is ignored', async () => {
    const { app, ctx } = await start({ IP_ALLOWLIST: '192.168.0.0/16' });
    expect((await at(app, '/api/auth/state', '203.0.113.5')).statusCode).toBe(403);
    expect((await at(app, '/api/auth/state', '203.0.113.5', { 'x-forwarded-for': '192.168.1.2' })).statusCode).toBe(403);
    expect((await at(app, '/healthz', '203.0.113.5')).statusCode).toBe(200);
    expect((await at(app, '/api/auth/state', '192.168.1.2')).statusCode).toBe(200);
    await app.close();
    ctx.db.close();
  });

  it('Cloudflare Access: without its token nothing answers but /healthz', async () => {
    const { app, ctx } = await start({ CF_ACCESS_TEAM_DOMAIN: 'time.cloudflareaccess.com', CF_ACCESS_AUD: 'aud' });
    expect((await at(app, '/api/auth/state', '192.168.1.2')).statusCode).toBe(403);
    expect((await at(app, '/api/auth/state', '192.168.1.2', { 'cf-access-jwt-assertion': 'a.b.c' })).statusCode).toBe(403);
    expect((await at(app, '/healthz', '192.168.1.2')).statusCode).toBe(200);
    vi.spyOn(ctx.cfAccess!, 'verify').mockImplementation(async (t) => (t === 'bom' ? {} : null));
    expect((await at(app, '/api/auth/state', '192.168.1.2', { cookie: 'CF_Authorization=bom' })).statusCode).toBe(200);
    await app.close();
    ctx.db.close();
  });

  it('headers: strict CSP, no framing, HSTS only over https', async () => {
    const { app, ctx } = await start();
    const h = (await at(app, '/healthz', '192.168.1.2')).headers;
    const csp = String(h['content-security-policy']);
    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(h['strict-transport-security']).toMatch(/max-age=31536000/);
    await app.close();
    ctx.db.close();
  });
});

it("the SSH layer itself refuses, before connecting, a host the user can't see or outside SSH_TARGET_ALLOWLIST", async () => {
  const { app, ctx } = await start({ SSH_TARGET_ALLOWLIST: '10.0.0.0/8' });
  const [a, b] = ['ana', 'bia'].map((username) => Users.create(ctx.db, { username, passwordHash: 'x', role: 'user' }));
  const h = Hosts.create(ctx.db, {
    owner_id: a.id, name: 'nas', hostname: '192.0.2.10', port: 22, username: 'root', auth_type: 'ask', password_enc: null, key_id: null, jump_host_id: null,
    group_name: '', tags: '[]', color: null, notes: '', mac_address: null, startup_command: null, shared: 0, record: 0, use_sudo: 0, favorite: 0,
  });
  await expect(ctx.ssh.run(b.id, h.id, 'id')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(ctx.ssh.run(a.id, h.id, 'id')).rejects.toMatchObject({ code: 'TARGET_DENIED' });
  await app.close();
  ctx.db.close();
});

describe('sign-in lifetime', () => {
  it('idle, absolute and second-step limits, for requests and open terminals', async () => {
    const { app, ctx } = await start();
    const u = Users.create(ctx.db, { username: 'dora', passwordHash: 'x', role: 'user' });
    const store = new SessionStore(ctx.db, { idleMs: 3600_000, maxMs: 24 * 3600_000 });
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    try {
      const idle = store.create(u.id, 'full', {});
      const used = store.create(u.id, 'full', {});
      const half = store.create(u.id, 'mfa', {});
      expect(store.check(half.session.id, false)).toBe(false);
      // Asking again and again does not stretch the time to type the code.
      const busy = store.create(u.id, 'mfa', {});
      vi.setSystemTime(t0 + 3 * 60_000);
      expect(store.resolve(busy.token)).not.toBeNull();
      const m = new TtlMap<string>(60_000);
      m.set('k', 'v');
      vi.setSystemTime(t0 + 6 * 60_000);
      expect(store.resolve(half.token)).toBeNull();
      expect(store.resolve(busy.token)).toBeNull();
      expect(m.get('k')).toBeUndefined();
      expect(store.check(used.session.id, true)).toBe(true); // typing in a terminal counts as activity
      vi.setSystemTime(t0 + 61 * 60_000);
      expect(store.check(idle.session.id, false)).toBe(false);
      expect(store.resolve(idle.token)).toBeNull();
      for (let h = 1; h < 24; h += 0.5) {
        vi.setSystemTime(t0 + h * 3600_000);
        expect(store.resolve(used.token)).not.toBeNull();
      }
      vi.setSystemTime(t0 + 24 * 3600_000);
      expect(store.check(used.session.id, false)).toBe(false);
      expect(store.resolve(used.token)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    await app.close();
    ctx.db.close();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('password rules', () => {
    expect(checkPasswordPolicy('Aa1-'.repeat(257))).toMatch(/too long/);
    expect(checkPasswordPolicy('ADMINistrator-9x', 'administrator')).toMatch(/username/);
  });
});
