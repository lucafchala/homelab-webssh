import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from './db/index.js';
import { newId } from './security/crypto.js';

export interface RecordingRow {
  id: string;
  user_id: string;
  host_id: string | null;
  host_name: string;
  session_id: string;
  cols: number;
  rows: number;
  size: number;
  started_at: number;
  ended_at: number | null;
}

/** One in-progress asciicast v2 recording (https://docs.asciinema.org/manual/asciicast/v2/). */
export class RecordingHandle {
  private readonly decoder = new StringDecoder('utf8');
  private readonly stream: fs.WriteStream;
  private readonly t0 = Date.now();
  private ended = false;
  private finished = false;

  constructor(
    readonly id: string,
    file: string,
    header: Record<string, unknown>,
    private readonly onEnd: (size: number) => void,
    onError: (err: Error) => void,
  ) {
    this.stream = fs.createWriteStream(file, { flags: 'w', mode: 0o600 });
    // Without a listener, a full disk would bring the whole server (and every open terminal) down.
    this.stream.on('error', (err) => {
      onError(err);
      this.finish();
    });
    this.writeLine(header);
  }

  private finish() {
    this.ended = true;
    if (this.finished) return;
    this.finished = true;
    this.onEnd(this.stream.bytesWritten);
  }

  private writeLine(v: unknown) {
    this.stream.write(JSON.stringify(v) + '\n');
  }

  private elapsed() {
    return Math.round(Date.now() - this.t0) / 1000;
  }

  output(chunk: Buffer) {
    if (this.ended) return;
    const text = this.decoder.write(chunk);
    if (text) this.writeLine([this.elapsed(), 'o', text]);
  }

  resize(cols: number, rows: number) {
    if (!this.ended) this.writeLine([this.elapsed(), 'r', `${cols}x${rows}`]);
  }

  marker(label: string) {
    if (!this.ended) this.writeLine([this.elapsed(), 'm', label]);
  }

  end() {
    if (this.ended) return;
    const rest = this.decoder.end();
    if (rest) this.writeLine([this.elapsed(), 'o', rest]);
    this.ended = true;
    this.stream.end(() => this.finish());
  }
}

export class Recorder {
  readonly dir: string;

  constructor(
    private readonly db: Db,
    dataDir: string,
    private readonly log?: FastifyBaseLogger,
  ) {
    this.dir = path.join(dataDir, 'recordings');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Recordings that a restart cut short: close them, or the retention cleanup would skip them forever.
    for (const r of db.all<{ id: string }>('SELECT id FROM recordings WHERE ended_at IS NULL')) {
      const st = fs.statSync(this.file(r.id), { throwIfNoEntry: false });
      db.run('UPDATE recordings SET ended_at = ?, size = ? WHERE id = ?', Math.round(st?.mtimeMs ?? Date.now()), st?.size ?? 0, r.id);
    }
  }

  file(id: string): string {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('bad recording id');
    return path.join(this.dir, `${id}.cast`);
  }

  start(meta: { userId: string; hostId: string; hostName: string; sessionId: string; cols: number; rows: number; title: string }): RecordingHandle {
    const id = newId();
    const startedAt = Date.now();
    this.db.run(
      'INSERT INTO recordings (id, user_id, host_id, host_name, session_id, cols, rows, size, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
      id,
      meta.userId,
      meta.hostId,
      meta.hostName,
      meta.sessionId,
      meta.cols,
      meta.rows,
      startedAt,
    );
    return new RecordingHandle(
      id,
      this.file(id),
      { version: 2, width: meta.cols, height: meta.rows, timestamp: Math.floor(startedAt / 1000), title: meta.title, env: { TERM: 'xterm-256color' } },
      (size) => this.db.run('UPDATE recordings SET ended_at = ?, size = ? WHERE id = ?', Date.now(), size, id),
      (err) => this.log?.error({ err, recording: id }, 'session recording failed'),
    );
  }

  list(userId: string | null, limit = 200) {
    const rows = userId
      ? this.db.all<RecordingRow & { username: string }>(
          'SELECT r.*, u.username FROM recordings r JOIN users u ON u.id = r.user_id WHERE r.user_id = ? ORDER BY r.started_at DESC LIMIT ?',
          userId,
          limit,
        )
      : this.db.all<RecordingRow & { username: string }>(
          'SELECT r.*, u.username FROM recordings r JOIN users u ON u.id = r.user_id ORDER BY r.started_at DESC LIMIT ?',
          limit,
        );
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      username: r.username,
      hostId: r.host_id,
      hostName: r.host_name,
      sessionId: r.session_id,
      cols: r.cols,
      rows: r.rows,
      size: r.size,
      startedAt: r.started_at,
      endedAt: r.ended_at,
    }));
  }

  get(id: string) {
    return this.db.get<RecordingRow>('SELECT * FROM recordings WHERE id = ?', id);
  }

  delete(id: string) {
    this.db.run('DELETE FROM recordings WHERE id = ?', id);
    fs.rmSync(this.file(id), { force: true });
  }

  deleteAllOf(userId: string) {
    for (const r of this.db.all<{ id: string }>('SELECT id FROM recordings WHERE user_id = ?', userId)) this.delete(r.id);
  }

  prune(retentionDays: number): number {
    if (retentionDays <= 0) return 0;
    const cutoff = Date.now() - retentionDays * 86400_000;
    const old = this.db.all<{ id: string }>('SELECT id FROM recordings WHERE started_at < ? AND ended_at IS NOT NULL', cutoff);
    for (const r of old) this.delete(r.id);
    return old.length;
  }
}
