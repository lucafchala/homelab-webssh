import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import type { FastifyInstance } from 'fastify';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/app.js';
import type { AppContext } from '../src/context.js';
import { totp } from '../src/security/totp.js';
import { SSHD, freePort, startSshd, type TestSshd } from './helpers/sshd.js';
import { Client } from './helpers/client.js';

const PASSWORD = 'Correct-Horse-Battery-9';

function openTerminal(base: string, client: Client, opts: WebSocket.ClientOptions = {}) {
  const ws = new WebSocket(base.replace('http', 'ws') + '/api/terminal/ws', { headers: { origin: base, cookie: client.cookieHeader() }, ...opts });
  const messages: any[] = [];
  let output = '';
  const waiters: (() => void)[] = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) output += data.toString();
    else messages.push(JSON.parse(data.toString()));
    waiters.splice(0).forEach((w) => w());
  });
  const until = (pred: () => boolean, ms = 15000) =>
    new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout; output=${JSON.stringify(output.slice(-500))} messages=${JSON.stringify(messages)}`)), ms);
      const check = () => {
        if (pred()) {
          clearTimeout(t);
          resolve();
        } else waiters.push(check);
      };
      check();
    });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return { ws, messages, get output() { return output; }, until, opened };
}

describe.skipIf(!SSHD)('integration: real sshd', () => {
  let sshd: TestSshd;
  let app: FastifyInstance;
  let ctx: AppContext;
  let base: string;
  let dataDir: string;
  const c = () => client;
  let client: Client;
  let hostId = '';
  let keyId = '';
  let totpSecret = '';

  beforeAll(async () => {
    sshd = await startSshd();
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webssh-data-'));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    const config = loadConfig({
      NODE_ENV: 'test',
      DATA_DIR: dataDir,
      PUBLIC_URL: base,
      PORT: String(port),
      SETUP_TOKEN: 'setup-token-for-tests',
      LOG_LEVEL: 'warn',
      TERMINAL_GRACE_MINUTES: '5',
      TLDR_ENABLED: 'false',
    });
    ({ app, ctx } = await buildApp(config, { logger: false, webDist: '/nonexistent' }));
    await app.listen({ host: '127.0.0.1', port });
    client = new Client(base);
  });

  afterAll(async () => {
    await app?.close();
    ctx?.db.close();
    sshd?.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('first-run setup requires the setup token', async () => {
    expect((await c().get('/api/auth/state')).json.setupRequired).toBe(true);
    const bad = await c().post('/api/auth/setup', { token: 'wrong', username: 'admin', password: PASSWORD });
    expect(bad.status).toBe(403);
    const ok = await c().post('/api/auth/setup', { token: 'setup-token-for-tests', username: 'admin', password: PASSWORD });
    expect(ok.status).toBe(200);
    const again = await new Client(base).post('/api/auth/setup', { token: 'setup-token-for-tests', username: 'evil', password: PASSWORD });
    expect(again.status).toBe(403);
  });

  it('forces 2FA enrolment before anything else', async () => {
    const me = await c().refreshCsrf();
    expect(me.json.needs2faSetup).toBe(true);
    const hosts = await c().get('/api/hosts');
    expect(hosts.status).toBe(403);
    expect(hosts.json.code).toBe('MFA_SETUP_REQUIRED');
  });

  it('rejects state changes without CSRF token or from another origin', async () => {
    const noCsrf = await c().req('POST', '/api/me/totp/setup', {}, { 'x-csrf-token': '' });
    expect(noCsrf.status).toBe(403);
    const evil = await c().req('POST', '/api/me/totp/setup', {}, { origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
  });

  it('enrols TOTP and returns recovery codes', async () => {
    const setup = await c().post('/api/me/totp/setup');
    expect(setup.status).toBe(200);
    expect(setup.json.qr).toMatch(/^data:image\/png;base64,/);
    totpSecret = setup.json.secret;
    const wrong = await c().post('/api/me/totp/enable', { code: '000000' });
    expect(wrong.status).toBe(400);
    const ok = await c().post('/api/me/totp/enable', { code: totp(totpSecret) });
    expect(ok.status).toBe(200);
    expect(ok.json.recoveryCodes).toHaveLength(10);
    expect((await c().refreshCsrf()).json.needs2faSetup).toBe(false);
  });

  it('an older session must confirm the password before adding a second factor', async () => {
    // Age every session past the 10-minute window.
    ctx.db.run('UPDATE sessions SET created_at = created_at - ?', 11 * 60_000);
    const none = await c().post('/api/me/passkeys/options', {});
    expect(none.status).toBe(403);
    expect(none.json.code).toBe('REAUTH_REQUIRED');
    const wrong = await c().post('/api/me/totp/setup', { password: 'nope-nope-nope' });
    expect(wrong.status).toBe(403);
    expect(wrong.json.code).toBe('REAUTH_REQUIRED');
    const ok = await c().post('/api/me/passkeys/options', { password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.json.challenge).toBeTruthy();
  });

  it('login needs password + TOTP; recovery codes are single use', async () => {
    const fresh = new Client(base);
    expect((await fresh.post('/api/auth/login', { username: 'admin', password: 'nope-nope-nope' })).status).toBe(401);
    const step1 = await fresh.post('/api/auth/login', { username: 'admin', password: PASSWORD });
    expect(step1.json.mfa.totp).toBe(true);
    // MFA-stage session cannot use the app
    expect((await fresh.get('/api/me')).status).toBe(401);
    // TOTP codes can't be replayed — wait for a fresh step if the enrolment code is still current.
    const code = totp(totpSecret, Date.now() + 30_000);
    const step2 = await fresh.post('/api/auth/mfa/totp', { code });
    expect(step2.status).toBe(200);
    expect((await fresh.refreshCsrf()).status).toBe(200);
    // logout
    expect((await fresh.post('/api/auth/logout')).status).toBe(200);
    expect((await fresh.get('/api/me')).status).toBe(401);
  });

  it('generates an SSH key and creates a host', async () => {
    const key = await c().post('/api/keys/generate', { name: 'test key', type: 'ed25519' });
    expect(key.status).toBe(200);
    expect(key.json.publicKey).toMatch(/^ssh-ed25519 /);
    expect(key.json).not.toHaveProperty('privateKey');
    keyId = key.json.id;
    fs.writeFileSync(sshd.authorizedKeys, key.json.publicKey + '\n');

    const host = await c().post('/api/hosts', {
      name: 'local test',
      hostname: '127.0.0.1',
      port: sshd.port,
      username: sshd.user,
      authType: 'key',
      keyId,
      tags: ['test'],
      group: 'lab',
      record: true,
    });
    expect(host.status).toBe(200);
    hostId = host.json.id;
    expect(host.json.hostKey).toBeNull();
  });

  it('host key must be trusted before non-interactive use (TOFU)', async () => {
    const stats = await c().get(`/api/hosts/${hostId}/stats`);
    expect(stats.status).toBe(409);
    expect(stats.json.code).toBe('HOST_KEY_UNKNOWN');

    const t1 = await c().post(`/api/hosts/${hostId}/test`);
    expect(t1.json.ok).toBe(false);
    expect(t1.json.hostKey.fingerprint).toMatch(/^SHA256:/);
    const t2 = await c().post(`/api/hosts/${hostId}/test`, { trustFingerprint: t1.json.hostKey.fingerprint });
    expect(t2.json.ok).toBe(true);
    expect(t2.json.output.length).toBeGreaterThan(0);
  });

  it('collects stats', async () => {
    const s = await c().get(`/api/hosts/${hostId}/stats`);
    expect(s.status).toBe(200);
    expect(s.json.cpu.cores).toBeGreaterThan(0);
    expect(s.json.memory.totalKb).toBeGreaterThan(0);
    expect(s.json.hostname.length).toBeGreaterThan(0);
  });

  it('runs commands via exec and gates dangerous ones', async () => {
    const r = await c().post(`/api/hosts/${hostId}/exec`, { command: 'echo exec-$((20+22))' });
    expect(r.status).toBe(200);
    expect(r.json.stdout.trim()).toBe('exec-42');
    expect(r.json.code).toBe(0);
    expect(r.json.risk.risk).toBe('read');
    const danger = await c().post(`/api/hosts/${hostId}/exec`, { command: 'sudo reboot' });
    expect(danger.status).toBe(428);
    const timeout = await c().post(`/api/hosts/${hostId}/exec`, { command: 'sleep 5', timeoutSec: 1 });
    expect(timeout.json.timedOut).toBe(true);
  });

  it('opens a terminal over WebSocket, survives detach, and re-attaches with screen state', async () => {
    const t = openTerminal(base, c());
    await t.opened;
    t.ws.send(JSON.stringify({ type: 'open', hostId, cols: 100, rows: 30 }));
    await t.until(() => t.messages.some((m) => m.type === 'ready'));
    const sessionId = t.messages.find((m) => m.type === 'created').sessionId;
    expect(t.messages.find((m) => m.type === 'ready').recording).toBe(true);
    t.ws.send(Buffer.from('echo marker-$((6*7))\r'));
    await t.until(() => t.output.includes('marker-42'));
    t.ws.close();
    await new Promise((r) => setTimeout(r, 300));

    // The session keeps running for the grace period…
    const live = await c().get('/api/terminals');
    expect(live.json.map((s: any) => s.id)).toContain(sessionId);

    // …and a new socket (e.g. from the phone) re-attaches with the screen restored.
    const t2 = openTerminal(base, c());
    await t2.opened;
    t2.ws.send(JSON.stringify({ type: 'attach', sessionId, cols: 80, rows: 24 }));
    await t2.until(() => t2.messages.some((m) => m.type === 'attached'));
    await t2.until(() => t2.output.includes('marker-42'));
    t2.ws.send(Buffer.from('echo second-$((1+1))\r'));
    await t2.until(() => t2.output.includes('second-2'));
    t2.ws.send(JSON.stringify({ type: 'close' }));
    await t2.until(() => t2.messages.some((m) => m.type === 'closed'));
    expect((await c().get('/api/terminals')).json).toHaveLength(0);
  });

  it('stores an asciicast recording of the session', async () => {
    await new Promise((r) => setTimeout(r, 300));
    const list = await c().get('/api/recordings');
    expect(list.json.length).toBe(1);
    const cast = await c().get(`/api/recordings/${list.json[0].id}`);
    const lines = cast.text.trim().split('\n');
    expect(JSON.parse(lines[0])).toMatchObject({ version: 2, width: 100, height: 30 });
    expect(cast.text).toContain('marker-42');
  });

  it('rejects unauthenticated and cross-origin WebSocket upgrades', async () => {
    const tryWs = (headers: Record<string, string>) =>
      new Promise<number>((resolve) => {
        const ws = new WebSocket(base.replace('http', 'ws') + '/api/terminal/ws', { headers });
        ws.on('open', () => (ws.close(), resolve(101)));
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('error', () => resolve(-1));
      });
    expect(await tryWs({ origin: base })).toBe(401);
    expect(await tryWs({ origin: 'https://evil.example', cookie: c().cookieHeader() })).toBe(403);
    expect(await tryWs({ cookie: c().cookieHeader() })).toBe(403);
    expect(await tryWs({ origin: base, cookie: c().cookieHeader() })).toBe(101);
  });

  it('prompts for an unknown host key on the WebSocket and can reject it', async () => {
    const h = await c().post('/api/hosts', { name: 'unknown key', hostname: 'localhost', port: sshd.port, username: sshd.user, authType: 'key', keyId });
    const t = openTerminal(base, c());
    await t.opened;
    t.ws.send(JSON.stringify({ type: 'open', hostId: h.json.id, cols: 80, rows: 24 }));
    await t.until(() => t.messages.some((m) => m.type === 'hostkey'));
    const q = t.messages.find((m) => m.type === 'hostkey');
    expect(q.fingerprint).toMatch(/^SHA256:/);
    t.ws.send(JSON.stringify({ type: 'answer', requestId: q.requestId, accept: false }));
    await t.until(() => t.messages.some((m) => m.type === 'error'));
    expect(t.messages.find((m) => m.type === 'error').code).toBe('HOST_KEY_REJECTED');
    await c().del(`/api/hosts/${h.json.id}`);
  });

  it('detects a changed host key (MITM protection)', async () => {
    ctx.db.run("UPDATE hosts SET host_key_fp = 'SHA256:not-the-real-key' WHERE id = ?", hostId);
    ctx.ssh.closeAll();
    await new Promise((r) => setTimeout(r, 300));
    const r = await c().post(`/api/hosts/${hostId}/test`);
    expect(r.json.ok).toBe(false);
    expect(r.json.code).toBe('HOST_KEY_MISMATCH');
    await c().post(`/api/hosts/${hostId}/reset-hostkey`);
    const t1 = await c().post(`/api/hosts/${hostId}/test`);
    const t2 = await c().post(`/api/hosts/${hostId}/test`, { trustFingerprint: t1.json.hostKey.fingerprint });
    expect(t2.json.ok).toBe(true);
  });

  it('SFTP: list, upload, read, edit with conflict detection, download, rename, delete', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webssh-sftp-'));
    const ls = await c().get(`/api/sftp/${hostId}/list?path=${encodeURIComponent(dir)}`);
    expect(ls.status).toBe(200);
    expect(ls.json.entries).toEqual([]);

    const form = new FormData();
    form.append('file', new Blob(['hello from upload\n']), 'note.txt');
    const up = await c().req('POST', `/api/sftp/${hostId}/upload?path=${encodeURIComponent(dir)}`, form);
    expect(up.status).toBe(200);
    expect(up.json.uploaded[0]).toEqual({ name: 'note.txt', size: 18 });
    const form2 = new FormData();
    form2.append('file', new Blob(['x']), 'note.txt');
    expect((await c().req('POST', `/api/sftp/${hostId}/upload?path=${encodeURIComponent(dir)}`, form2)).status).toBe(409);

    const file = path.join(dir, 'note.txt');
    const rd = await c().get(`/api/sftp/${hostId}/read?path=${encodeURIComponent(file)}`);
    expect(rd.json.content).toBe('hello from upload\n');
    const wr = await c().put(`/api/sftp/${hostId}/write`, { path: file, content: 'edited\n', expectedMtime: rd.json.mtime });
    expect(wr.status).toBe(200);
    expect(fs.readFileSync(file, 'utf8')).toBe('edited\n');
    const stale = await c().put(`/api/sftp/${hostId}/write`, { path: file, content: 'x', expectedMtime: rd.json.mtime - 100 });
    expect(stale.status).toBe(409);

    const dl = await c().get(`/api/sftp/${hostId}/download?path=${encodeURIComponent(file)}`);
    expect(dl.text).toBe('edited\n');
    expect(dl.headers.get('content-disposition')).toMatch(/attachment/);

    expect((await c().post(`/api/sftp/${hostId}/mkdir`, { path: path.join(dir, 'sub') })).status).toBe(200);
    expect((await c().post(`/api/sftp/${hostId}/rename`, { from: file, to: path.join(dir, 'sub', 'moved.txt') })).status).toBe(200);
    const tgz = await fetch(`${base}/api/sftp/${hostId}/download?path=${encodeURIComponent(path.join(dir, 'sub'))}`, { headers: { cookie: c().cookieHeader() } });
    expect(tgz.headers.get('content-type')).toBe('application/gzip');
    const buf = Buffer.from(await tgz.arrayBuffer());
    expect(buf[0]).toBe(0x1f);
    expect(buf[1]).toBe(0x8b);

    expect((await c().post(`/api/sftp/${hostId}/delete`, { paths: [path.join(dir, 'sub')] })).status).not.toBe(200); // non-empty without recursive
    expect((await c().post(`/api/sftp/${hostId}/delete`, { paths: [path.join(dir, 'sub')], recursive: true })).status).toBe(200);
    expect(fs.existsSync(path.join(dir, 'sub'))).toBe(false);
    expect((await c().post(`/api/sftp/${hostId}/delete`, { paths: ['/'], recursive: true })).status).toBe(400);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('SFTP: a file that is not UTF-8 is not opened for editing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webssh-latin-'));
    try {
      const read = (f: string) => c().get(`/api/sftp/${hostId}/read?path=${encodeURIComponent(path.join(dir, f))}`);
      fs.writeFileSync(path.join(dir, 'latin1.conf'), Buffer.from([0x63, 0xe1, 0x0a])); // "cá" in latin-1
      fs.writeFileSync(path.join(dir, 'utf8.conf'), 'cá ✓\n');
      expect((await read('latin1.conf')).json).toMatchObject({ binary: true, content: '' });
      expect((await read('utf8.conf')).json).toMatchObject({ binary: false, content: 'cá ✓\n' });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SFTP save keeps symlinks and the file owner', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webssh-sftp-'));
    const real = path.join(dir, 'real', 'site.conf');
    const link = path.join(dir, 'enabled.conf');
    fs.mkdirSync(path.dirname(real));
    fs.writeFileSync(real, 'old\n', { mode: 0o640 });
    fs.symlinkSync('real/site.conf', link);
    const root = process.getuid?.() === 0;
    if (root) fs.chownSync(real, 1234, 2345);
    expect((await c().put(`/api/sftp/${hostId}/write`, { path: link, content: 'new\n' })).status).toBe(200);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, 'utf8')).toBe('new\n');
    const st = fs.statSync(real);
    expect(st.mode & 0o7777).toBe(0o640);
    if (root) expect([st.uid, st.gid]).toEqual([1234, 2345]);
    expect(fs.readdirSync(path.dirname(real))).toEqual(['site.conf']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('an upload that fails halfway leaves the file it was replacing untouched', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webssh-sftp-'));
    const file = path.join(dir, 'backup.bin');
    fs.writeFileSync(file, 'original\n', { mode: 0o600 });
    const url = `/api/sftp/${hostId}/upload?overwrite=1&path=${encodeURIComponent(dir)}`;
    const form = (data: BlobPart) => {
      const f = new FormData();
      f.append('file', new Blob([data]), 'backup.bin');
      return f;
    };
    const config = ctx.config as { maxUploadBytes: number };
    const limit = config.maxUploadBytes;
    try {
      // Over the limit.
      config.maxUploadBytes = 100_000;
      const big = await c().req('POST', url, form(new Uint8Array(300_000)));
      expect(big.status, big.text).toBe(413);
      expect(fs.readFileSync(file, 'utf8')).toBe('original\n');
      expect(fs.readdirSync(dir)).toEqual(['backup.bin']);
    } finally {
      config.maxUploadBytes = limit;
    }

    // Connection lost.
    const req = http.request(base + url, {
      method: 'POST',
      headers: { origin: base, cookie: c().cookieHeader(), 'x-csrf-token': c().csrf, 'content-type': 'multipart/form-data; boundary=XX', 'content-length': '5000000' },
    });
    req.on('error', () => {});
    req.write('--XX\r\nContent-Disposition: form-data; name="file"; filename="backup.bin"\r\nContent-Type: application/octet-stream\r\n\r\n');
    req.write(Buffer.alloc(200_000));
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toHaveLength(2), 5000);
    req.destroy();
    await vi.waitFor(() => expect(fs.readdirSync(dir)).toEqual(['backup.bin']), 5000);
    expect(fs.readFileSync(file, 'utf8')).toBe('original\n');

    // And one that works replaces it, keeping the permissions.
    expect((await c().req('POST', url, form('new\n'))).status).toBe(200);
    expect(fs.readFileSync(file, 'utf8')).toBe('new\n');
    expect(fs.statSync(file).mode & 0o7777).toBe(0o600);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('a sudo save also notices that the file changed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webssh-sudo-'));
    const file = path.join(dir, 'app.conf');
    fs.writeFileSync(file, 'old\n');
    fs.utimesSync(file, 1_700_000_000, 1_700_000_000);
    // A stand-in for sudo: the machine running the tests may not have it.
    const run = ctx.ssh.exec.bind(ctx.ssh);
    const spy = vi.spyOn(ctx.ssh, 'exec').mockImplementation((conn, cmd, opts) => run(conn, cmd.replaceAll('sudo -n ', ''), opts));
    ctx.db.run('UPDATE hosts SET use_sudo = 1 WHERE id = ?', hostId);
    try {
      const rd = await c().get(`/api/sftp/${hostId}/read?sudo=1&path=${encodeURIComponent(file)}`);
      expect(rd.json).toMatchObject({ content: 'old\n', mtime: 1_700_000_000 });
      const save = (content: string, expectedMtime?: number) => c().put(`/api/sftp/${hostId}/write`, { path: file, content, expectedMtime, sudo: true });
      const ok = await save('mine\n', rd.json.mtime);
      expect(ok.status, ok.text).toBe(200);
      expect(ok.json.mtime).toBe(Math.floor(fs.statSync(file).mtimeMs / 1000));
      const stale = await save('mine again\n', rd.json.mtime);
      expect(stale.status).toBe(409);
      expect(stale.json.code).toBe('MODIFIED');
      expect(fs.readFileSync(file, 'utf8')).toBe('mine\n');
      expect((await save('forced\n')).status).toBe(200);
      expect(fs.readFileSync(file, 'utf8')).toBe('forced\n');
    } finally {
      spy.mockRestore();
      ctx.db.run('UPDATE hosts SET use_sudo = 0 WHERE id = ?', hostId);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a broken SFTP channel does not take the server down', async () => {
    const user = ctx.db.get<{ id: string }>("SELECT id FROM users WHERE username = 'admin'")!.id;
    const lease = await ctx.ssh.lease(user, hostId);
    const first = await lease.conn.sftp();
    expect(() => first.emit('error', new Error('malformed packet'))).not.toThrow();
    expect(await lease.conn.sftp()).not.toBe(first);
    lease.release();
  });

  it('editing a host while someone decides on its key discards that attempt', async () => {
    const h = { name: 'edited midway', hostname: 'localhost', port: sshd.port, username: sshd.user, authType: 'key', keyId };
    const id = (await c().post('/api/hosts', h)).json.id;
    const user = ctx.db.get<{ id: string }>("SELECT id FROM users WHERE username = 'admin'")!.id;
    let asked!: () => void;
    let answer!: (ok: boolean) => void;
    const question = new Promise<void>((r) => (asked = r));
    const attempt = ctx.ssh.lease(user, id, { confirmHostKey: () => (asked(), new Promise((r) => (answer = r))), prompt: async () => null });
    const failed = expect(attempt).rejects.toMatchObject({ code: 'CONNECT_FAILED' });
    await question;
    expect((await c().put(`/api/hosts/${id}`, { ...h, hostname: '127.0.0.1' })).status).toBe(200);
    await failed;
    // Saying yes to the old machine's key must not pin it on the new one.
    answer(true);
    await new Promise((r) => setTimeout(r, 100));
    expect(ctx.db.get<{ host_key_fp: string | null }>('SELECT host_key_fp FROM hosts WHERE id = ?', id)!.host_key_fp).toBeNull();
    expect(ctx.ssh.list().filter((x) => x.hostId === id)).toHaveLength(0);
    // The next one connects to the host as it is now.
    const lease = await ctx.ssh.lease(user, id, { confirmHostKey: async () => true, prompt: async () => null });
    expect(lease.conn.host.hostname).toBe('127.0.0.1');
    lease.release();
    await c().del(`/api/hosts/${id}`);
  });

  it('disabling an account closes the connections it has open', async () => {
    const u = await c().post('/api/admin/users', { username: 'leaving', password: 'Another-Horse-Battery-7', role: 'user' });
    expect(u.status, u.text).toBe(200);
    ctx.db.run('UPDATE hosts SET shared = 1 WHERE id = ?', hostId);
    try {
      await ctx.ssh.lease(u.json.id, hostId);
      const open = () => ctx.ssh.list().filter((x) => x.userId === u.json.id);
      expect(open()).toHaveLength(1);
      expect((await c().req('PATCH', `/api/admin/users/${u.json.id}`, { disabled: true })).status).toBe(200);
      await vi.waitFor(() => expect(open()).toHaveLength(0), 3000);
    } finally {
      ctx.db.run('UPDATE hosts SET shared = 0 WHERE id = ?', hostId);
      await c().del(`/api/admin/users/${u.json.id}`);
    }
  });

  it('after a host is edited, nothing new runs on the old machine', async () => {
    const other = await startSshd();
    fs.copyFileSync(sshd.authorizedKeys, other.authorizedKeys);
    const h = { name: 'moves', hostname: '127.0.0.1', port: sshd.port, username: sshd.user, authType: 'key', keyId };
    const id = (await c().post('/api/hosts', h)).json.id;
    try {
      const fp = (await c().post(`/api/hosts/${id}/test`)).json.hostKey.fingerprint;
      expect((await c().post(`/api/hosts/${id}/test`, { trustFingerprint: fp })).json.ok).toBe(true);
      const t = openTerminal(base, c());
      await t.opened;
      t.ws.send(JSON.stringify({ type: 'open', hostId: id, cols: 80, rows: 24 }));
      await t.until(() => t.messages.some((m) => m.type === 'ready'));

      expect((await c().put(`/api/hosts/${id}`, { ...h, port: other.port })).status).toBe(200);
      const r = await c().post(`/api/hosts/${id}/exec`, { command: 'echo $SSH_CONNECTION' });
      expect(r.status, r.text).toBe(409); // new machine, key not trusted yet
      // The terminal that was already open keeps its connection…
      t.ws.send(Buffer.from('echo still-$((40+2))\r'));
      await t.until(() => t.output.includes('still-42'));
      expect(ctx.ssh.list().filter((x) => x.hostId === id)).toHaveLength(1);
      // …which goes away with it instead of lingering in the pool.
      t.ws.send(JSON.stringify({ type: 'close' }));
      await t.until(() => t.messages.some((m) => m.type === 'closed'));
      await new Promise((res) => setTimeout(res, 300));
      expect(ctx.ssh.list().filter((x) => x.hostId === id)).toHaveLength(0);
    } finally {
      await c().del(`/api/hosts/${id}`);
      other.stop();
    }
  });

  it('a terminal still gets its prompts when the dashboard is already connecting', async () => {
    const h = await c().post('/api/hosts', { name: 'race', hostname: 'localhost', port: sshd.port, username: sshd.user, authType: 'key', keyId });
    const user = ctx.db.get<{ id: string }>("SELECT id FROM users WHERE username = 'admin'")!.id;
    const asked: string[] = [];
    const [stats, terminal] = await Promise.allSettled([
      ctx.ssh.lease(user, h.json.id),
      ctx.ssh.lease(user, h.json.id, { confirmHostKey: async (i) => (asked.push(i.fingerprint), true), prompt: async () => null }),
    ]);
    expect(stats.status).toBe('rejected');
    expect(terminal.status).toBe('fulfilled');
    expect(asked).toHaveLength(1);
    if (terminal.status === 'fulfilled') terminal.value.release();
    await c().del(`/api/hosts/${h.json.id}`);
  });

  it('drops a terminal client that stopped answering, without ending the shell', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const dead = openTerminal(base, c(), { autoPong: false });
      const live = openTerminal(base, c());
      await Promise.all([dead.opened, live.opened]);
      dead.ws.send(JSON.stringify({ type: 'open', hostId, cols: 80, rows: 24 }));
      await dead.until(() => dead.messages.some((m) => m.type === 'ready'));
      const sessionId = dead.messages.find((m) => m.type === 'created').sessionId;
      live.ws.send(JSON.stringify({ type: 'attach', sessionId }));
      await live.until(() => live.messages.some((m) => m.type === 'attached'));
      for (let i = 0; i < 5; i++) {
        vi.advanceTimersByTime(25_000);
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(dead.ws.readyState).toBe(WebSocket.CLOSED);
      expect(live.ws.readyState).toBe(WebSocket.OPEN);
      expect(ctx.terminals.get(sessionId)?.clientCount).toBe(1);
      live.ws.send(JSON.stringify({ type: 'close' }));
      await live.until(() => live.messages.some((m) => m.type === 'closed'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('a hung command that ignores signals still times out', async () => {
    const t0 = Date.now();
    const r = await c().post(`/api/hosts/${hostId}/exec`, { command: "trap '' HUP TERM PIPE; echo go; sleep 6; sleep 6", timeoutSec: 1 });
    expect(r.json.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  it('installs a key on a host (ssh-copy-id) idempotently', async () => {
    const k2 = await c().post('/api/keys/generate', { name: 'second', type: 'ed25519' });
    const r = await c().post(`/api/keys/${k2.json.id}/install`, { hostId, switchHost: false });
    expect(r.status).toBe(200);
    // authorized_keys here is the sshd-configured file, the install wrote to ~/.ssh/authorized_keys on the "remote"
    expect(['installed', 'already-present']).toContain(r.json.result);
    const again = await c().post(`/api/keys/${k2.json.id}/install`, { hostId, switchHost: false });
    expect(again.json.result).toBe('already-present');
  });

  it('installing a key does not glue it to an unterminated last line', async () => {
    const file = path.join(sshd.home, '.ssh', 'authorized_keys');
    fs.writeFileSync(file, 'ssh-ed25519 AAAAold someone@else');
    const k = await c().post('/api/keys/generate', { name: 'third', type: 'ed25519' });
    expect((await c().post(`/api/keys/${k.json.id}/install`, { hostId, switchHost: false })).json.result).toBe('installed');
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    expect(lines[0]).toBe('ssh-ed25519 AAAAold someone@else');
    expect(lines[1]).toMatch(/^ssh-ed25519 AAAA/);
    expect(lines).toHaveLength(3);
  });

  it('a reboot that never reached the host is an error, not a success', async () => {
    const h = await c().post('/api/hosts', { name: 'offline', hostname: '127.0.0.1', port: await freePort(), username: 'nobody', authType: 'key', keyId });
    const r = await c().post(`/api/hosts/${h.json.id}/power`, { action: 'reboot' });
    expect(r.status, r.text).toBeGreaterThanOrEqual(400);
    const a = await c().get('/api/admin/audit?limit=20');
    expect(a.json.find((e: any) => e.action === 'host.reboot')).toMatchObject({ target: 'offline', success: false });
    await c().del(`/api/hosts/${h.json.id}`);
  });

  it('an admin who redirects someone else\'s host does not get their saved password sent there', async () => {
    const u = await c().post('/api/admin/users', { username: 'owner', password: 'Another-Horse-Battery-7', role: 'user' });
    const h = { name: 'theirs', hostname: '127.0.0.1', port: 22, username: 'root', authType: 'password' };
    const id = (await c().post('/api/hosts', { ...h, password: 'their-secret' })).json.id;
    ctx.db.run('UPDATE hosts SET owner_id = ?, shared = 1 WHERE id = ?', u.json.id, id);
    const saved = () => !!ctx.db.get<{ password_enc: string | null }>('SELECT password_enc FROM hosts WHERE id = ?', id)!.password_enc;
    try {
      expect((await c().put(`/api/hosts/${id}`, { ...h, name: 'renamed' })).status).toBe(200);
      expect(saved()).toBe(true);
      expect((await c().put(`/api/hosts/${id}`, { ...h, hostname: '127.0.0.2' })).status).toBe(200);
      expect(saved()).toBe(false);
    } finally {
      await c().del(`/api/hosts/${id}`);
      await c().del(`/api/admin/users/${u.json.id}`);
    }
  });

  it('un-sharing a host ends the other users\' terminals on it', async () => {
    const u = await c().post('/api/admin/users', { username: 'guest', password: 'Another-Horse-Battery-7', role: 'user' });
    const h = { name: 'lent', hostname: '127.0.0.1', port: sshd.port, username: sshd.user, authType: 'key', keyId };
    const id = (await c().post('/api/hosts', { ...h, shared: true })).json.id;
    try {
      const fp = (await c().post(`/api/hosts/${id}/test`)).json.hostKey.fingerprint;
      await c().post(`/api/hosts/${id}/test`, { trustFingerprint: fp });
      const t = openTerminal(base, c());
      await t.opened;
      t.ws.send(JSON.stringify({ type: 'open', hostId: id, cols: 80, rows: 24 }));
      await t.until(() => t.messages.some((m) => m.type === 'ready'));
      const s = ctx.terminals.listAll().find((x) => x.hostId === id)!;
      Object.assign(ctx.terminals.get(s.id)!, { userId: u.json.id }); // as if the guest had opened it
      expect((await c().put(`/api/hosts/${id}`, { ...h, shared: false })).status).toBe(200);
      await t.until(() => t.messages.some((m) => m.type === 'closed'));
    } finally {
      await c().del(`/api/hosts/${id}`);
      await c().del(`/api/admin/users/${u.json.id}`);
    }
  });

  it('deleting an account deletes its recordings from the disk', async () => {
    const u = await c().post('/api/admin/users', { username: 'recorded', password: 'Another-Horse-Battery-7', role: 'user' });
    const r = ctx.recorder.start({ userId: u.json.id, hostId, hostName: 'lab', sessionId: 's', cols: 80, rows: 24, title: 't' });
    r.end();
    await vi.waitFor(() => expect(ctx.db.get<{ ended_at: number | null }>('SELECT ended_at FROM recordings WHERE id = ?', r.id)!.ended_at).toBeTruthy());
    expect(fs.existsSync(ctx.recorder.file(r.id))).toBe(true);
    await c().del(`/api/admin/users/${u.json.id}`);
    expect(fs.existsSync(ctx.recorder.file(r.id))).toBe(false);
  });

  it('a saved AI key does not follow the assistant to another address', async () => {
    const put = (ai: unknown) => c().put('/api/admin/settings', { ai });
    await put({ provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-saved' });
    await put({ maxTokens: 4096 });
    expect(ctx.settings.ai()?.apiKey).toBe('sk-saved');
    await put({ baseUrl: 'https://elsewhere.example/v1' });
    expect(ctx.settings.ai()?.apiKey).toBeUndefined();
    const cfg = ctx.config.ai as { provider: string; apiKey?: string; baseUrl?: string };
    const before = { ...cfg };
    Object.assign(cfg, { provider: 'openai', apiKey: 'sk-env', baseUrl: undefined });
    try {
      expect(ctx.settings.ai()?.apiKey).toBeUndefined(); // the key from .env stays with its own address
      await put({ baseUrl: 'https://api.openai.com/v1' });
      expect(ctx.settings.ai()?.apiKey).toBe('sk-env');
    } finally {
      Object.assign(cfg, before);
      await put({ provider: 'none', baseUrl: '' });
    }
  });

  it('serves the local-first help', async () => {
    const r = await c().get('/api/help/search?q=' + encodeURIComponent('what is using port 443'));
    expect(r.json.confidence).toBe('high');
    expect(r.json.recipes[0].id).toBe('port-in-use');
    const man = await c().get(`/api/help/man/${hostId}/ls`);
    expect([200, 404]).toContain(man.status); // man pages may not be installed in CI images
    // --help runs the program, so it is a POST and is audited.
    const help = await c().post(`/api/help/man/${hostId}/ls`);
    expect(help.json.text).toMatch(/usage/i);
  });

  it('writes an audit trail', async () => {
    const a = await c().get('/api/admin/audit?limit=500');
    const actions = new Set(a.json.map((e: any) => e.action));
    for (const x of ['auth.setup', 'auth.login', 'auth.totp_enable', 'host.create', 'ssh.hostkey_trust', 'terminal.open', 'terminal.close', 'exec.user', 'sftp.upload', 'sftp.write', 'sftp.read', 'help.run', 'ssh.hostkey_mismatch']) {
      expect(actions, x).toContain(x);
    }
    expect(a.json.some((e: any) => e.action === 'auth.login' && !e.success)).toBe(true);
  });

  it('never returns secrets', async () => {
    const hosts = await c().get('/api/hosts');
    const keys = await c().get('/api/keys');
    await c().put('/api/admin/settings', { ai: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-never-shown' } });
    const pw = await c().post('/api/hosts', { name: 'with-password', hostname: '127.0.0.1', port: 22, username: 'root', authType: 'password', password: 'never-shown-either' });
    const rest = await Promise.all(['/api/hosts', '/api/me', '/api/admin/settings', '/api/admin/users', '/api/admin/audit?limit=500', '/api/recordings', '/api/snippets'].map((u) => c().get(u)));
    for (const r of rest) expect(r.status).toBe(200);
    const blob = JSON.stringify([hosts.json, keys.json, pw.json, ...rest.map((r) => r.json)]);
    expect(blob).not.toMatch(/PRIVATE KEY|password_enc|private_key_enc|password_hash|totp_secret|apiKeyEnc|v1:|never-shown/);
    expect(blob).not.toContain(totpSecret);
    await c().del(`/api/hosts/${pw.json.id}`);
    await c().put('/api/admin/settings', { ai: { provider: 'none', baseUrl: '', apiKey: '' } });
    const raw = ctx.db.get<{ private_key_enc: string }>('SELECT private_key_enc FROM ssh_keys LIMIT 1');
    expect(raw?.private_key_enc.startsWith('v1:')).toBe(true);
  });

  it('wrong 2FA codes lock the account even when the password is right each time', async () => {
    ctx.db.run('UPDATE users SET locked_until = NULL, failed_attempts = 0');
    const thief = new Client(base);
    // Entering the known password again must not clear the count of wrong codes.
    for (let i = 0; i < 5; i++) {
      expect((await thief.post('/api/auth/login', { username: 'admin', password: PASSWORD })).status).toBe(200);
      expect((await thief.post('/api/auth/mfa/totp', { code: '000000' })).status).toBe(401);
    }
    expect(ctx.ipThrottle.blocked('127.0.0.1')).toBe(false);
    // Locked: not even a right code passes on the session that already has the password step.
    ctx.db.run('UPDATE users SET totp_last_step = NULL');
    expect((await thief.post('/api/auth/mfa/totp', { code: totp(totpSecret) })).status).toBe(423);
    expect((await thief.post('/api/auth/login', { username: 'admin', password: PASSWORD })).status).toBe(423);
    ctx.db.run('UPDATE users SET locked_until = NULL, failed_attempts = 0');
  });

  it('wrong passwords inside a session count towards the lockout too', async () => {
    ctx.db.run('UPDATE users SET locked_until = NULL, failed_attempts = 0');
    for (let i = 0; i < 5; i++) expect((await c().post('/api/me/totp/disable', { password: `wrong-${i}` })).status).toBe(401);
    expect((await c().post('/api/me/recovery-codes', { password: PASSWORD })).status).toBe(423);
    const a = await c().get('/api/admin/audit?limit=20');
    expect(a.json.filter((e: any) => e.action === 'auth.totp_disable' && !e.success).length).toBeGreaterThanOrEqual(5);
    ctx.db.run('UPDATE users SET locked_until = NULL, failed_attempts = 0');
    ctx.ipThrottle.reset('127.0.0.1');
  });

  it('a username that does not exist locks like a real one', async () => {
    const other = new Client(base);
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await other.post('/api/auth/login', { username: 'Nobody-Here', password: 'wrong-password' })).status);
    expect(codes).toEqual([401, 401, 401, 401, 401, 423]);
    ctx.ipThrottle.reset('127.0.0.1');
  });

  it('locks an account after repeated failures', async () => {
    const other = new Client(base);
    for (let i = 0; i < 5; i++) await other.post('/api/auth/login', { username: 'admin', password: 'wrong-password-' + i });
    const locked = await other.post('/api/auth/login', { username: 'admin', password: PASSWORD });
    expect(locked.status).toBe(423);
    ctx.db.run('UPDATE users SET locked_until = NULL, failed_attempts = 0');
  });
});
