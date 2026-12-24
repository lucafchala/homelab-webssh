# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- Generating an ed25519 key no longer fails about once in 256 tries with an internal error (the SSH library produced a malformed key; another one is now generated).
- AI assistant: a connection that drops in the middle of an answer says so, instead of showing a bare API error.
- Mobile key bar: Ctrl/Alt now also modify the bar's own keys (arrows, Home/End, PgUp/PgDn, Del, F1–F12, Tab) instead of staying armed and hijacking the next typed letter; added a **Shift** key (Shift+Tab = back-tab); modifier buttons expose `aria-pressed`.
- File manager: the "Empty folder" message spans the whole table again instead of being squeezed into the first column.
- File editor: saving through a symlink updates the file it points to instead of replacing the link, and the file keeps its owner and group.
- Closing a terminal while its shell is still opening is no longer audited as a failed `terminal.open`.
- Session recordings: a full disk stops the recording (and logs it) instead of crashing the server with every open terminal; recordings cut short by a restart are closed at startup, so `RECORDINGS_RETENTION_DAYS` applies to them too.
- Terminals: a client that vanished without closing (phone out of range) is dropped after about 100 s without an answer, instead of holding back the output for the other devices attached to the session.
- Commands that ignore signals no longer outlive their timeout: the answer comes about a second after it, marked as timed out.
- After a host's address, credentials or pinned key change, new commands, files and terminals connect to the host as it is now. While a terminal was open they kept running on the old machine.
- Opening a terminal while the dashboard is already connecting to the same host shows the host-key or password prompt instead of failing with the dashboard's error.
- Dialogs take the keyboard: the command palette, prompts, the 2FA code and the scrollback search are ready to type in without a click (what was typed used to go to the terminal behind). Tab stays inside the dialog, Esc closes only the topmost one, and leaving a host, snippet or file with unsaved changes asks first.
- The command palette has a close button on phones, where it fills the screen.
- Phone layout: a long file name no longer pushes a file's Edit / Download / Delete buttons, or the editor's close button, off the screen; the user list and the audit log fit without scrolling sideways; long host names end in "…"; notifications no longer cover the bottom bar.
- Inserting a command from Help, the AI panel or a snippet shows the terminal it went to, and says so when none is open.
- The sidebar no longer shows a green dot on a host whose connection failed.
- Dashboard errors have a Retry button, and the Updates tab no longer keeps one host's error when you switch to another. A recording list or recording that can't be loaded says so instead of staying blank.
- Uploads that replace a file no longer damage it when they stop halfway: past the size limit the original was deleted, and a lost connection left it cut short. The new file now takes its place only once it is complete, with the same permissions and owner.
- File editor: a save with sudo warns when the file changed since you opened it, like a normal save.
- An error on a connection's SFTP channel no longer stops the server, with every open terminal.
- Editing a host (or resetting its key) while a connection to it is waiting for an answer stops that attempt. Accepting the key then pinned the old machine's key on the new address.
- **Running sessions** can be opened on a phone, as the guide says, and are also listed when no terminal is open.
- File editor: Ctrl/⌘+S saves what is on screen (it did nothing on a file just opened). A file that is not UTF-8, such as latin-1, is no longer opened as text, because saving it corrupted every accented character.
- Reboot / Shut down says when the host could not be reached instead of reporting success.
- Installing a key on a host whose `authorized_keys` does not end in a new line no longer joins the two keys, which broke both.
- Stopping an AI answer, or closing its tab, stops the request to the provider (it kept running and being paid for).
- *Restart* on a terminal ends the old shell instead of leaving it running in the background; after seeking in a recording, playback continues from there.
- Command examples from tldr-pages are asked for again after a network failure (it was remembered for a day as "no page").
- `cli unlock` no longer re-enables a disabled account; `list-users` shows passkeys.
- Installing the app (PWA) works behind Cloudflare Access; the offline copy is renewed with each version and never holds an error or sign-in page.
- Failures when deleting or renaming keys, snippets, recordings, devices and terminals are shown; Admin pages have a Retry button.
- `deploy/backup.sh` fails when the backup fails: it left a truncated file that also pushed good ones out of the 14 kept. Recordings no longer pass through the container's memory.
- The fail2ban filter matches Docker's log format.

### Changed
- Shorter pages on a phone: the page name is shown once, the dashboard tiles sit two per row, and page tools share a line. Files can be renamed and given new permissions from a phone (select one).
- Touch screens: small buttons are at least 36 px and main ones 40 px, fields use 16 px text (iOS no longer zooms in on them), and the key bar's `›` stays in view instead of sitting after 18 keys.
- Readability: faint text, links and coloured buttons meet 4.5:1 contrast in both themes; animations are toned down when the system asks for reduced motion.
- Keyboard and screen readers: hosts, groups, terminal tabs and files can be reached with Tab and opened with Enter; icon buttons have names, and the dashboard's Reboot / Shut down buttons say so (the old reboot icon looked like Refresh).
- Clearer messages: a refused, unreachable or unknown host says what to check instead of `connect ECONNREFUSED`; a missing hostname or username is explained in the form; a filter that matches nothing says so (Files used to call the folder empty).
- Changing a user's role or disabling an account asks first. Key type and user role are chosen from a list (a typo silently became Ed25519 / user).
- Audit log details open in full with a click or tap.
- Dependencies: Preact 11, Vite 8, TypeScript 7, Vitest 5.1, @fastify/static 11, Anthropic SDK 1.22 (API version `2026-10-21`), Fastify 5.12.10, zod 4.6.7, jose 6.2.13; GitHub Actions on their current majors. Numeric inline styles now spell out `px`, because Preact 11 stopped adding it. `@types/node` stays on 22, matching the runtime.

### Security
- Disabling or deleting an account also closes its SSH connections, including the ones still being made, and not only its terminals.
- Patched transitive advisories in `ws` (high), `fast-uri`, `ip-address` and `semver`.
- Command risk classifier: options hidden by shell quoting or expansion (`find . "-delete"`, `sort "-o" f`), GNU abbreviations (`--outp=f`) and a few options that write files or run programs (`less -o`, `man -P`, `journalctl --cursor-file`…) no longer count as read-only, so *auto-run read-only* always asks for them. `rm "-rf" /` is now dangerous.
- Command risk classifier rewritten to read a command as the shell does: comments, line continuations, here-documents, `sudo` by its full path, `xargs`, `watch`, and what is inside `sh -c '…'`. Options it doesn't know are never read-only.
- Terminal output sent to the assistant can't close its own envelope with a nested or oddly spaced tag.
- Wrong passwords typed inside a session (turning off 2FA, new recovery codes, changing the password) count towards the lockout and are audited. Unknown usernames lock like real ones, so the answer no longer tells which accounts exist.
- Saved secrets stay with what they were saved for: the AI key is cleared when the provider or address changes (the one in `.env` only goes to its own address), and a host's password is cleared when an admin points someone else's host to another machine or user.
- Un-sharing a host closes the other users' terminals on it; deleting a key, or switching a host to another one, closes the connections made with it. Deleting an account deletes its recordings from the disk.
- Audit log: opening a file, updating a snippet, watching someone else's recording, running `--help` on a host, un-pinning a host key by editing the host, and deletions that fail halfway.
- The file manager refuses to delete the home directory, or anything above it, under any spelling.
- Release images are only published after the full test suite passes. The tunnel token is no longer visible inside the WebSSH container.
- Wrong 2FA codes now lock the account. Entering the right password cleared the failure counters, so someone who had the password could guess codes without ever reaching the lockout; an existing lock now also applies to the second step.

## [1.0.0] — 2026-10-02

First public release.

### Added
- Browser SSH terminals (xterm.js): tabs, grid view, broadcast input, scrollback search, sessions that survive disconnects and re-attach from any device, mobile key bar, PWA.
- Host manager: SSH keys / saved passwords / ask, jump hosts, host-key pinning (TOFU), groups/tags/colours, startup commands, Wake-on-LAN, `~/.ssh/config` import, `ssh-copy-id`-style key install.
- SFTP file manager with drag-and-drop upload, folder download as `.tar.gz`, and a CodeMirror editor (atomic saves, conflict detection, optional sudo).
- Host dashboard: system stats, Docker containers, systemd services, pending package updates, reboot/shutdown.
- Snippets with variables; run on many hosts at once.
- Local-first command help: 137 commands, 44 task recipes, 8 key sheets, tldr-pages and remote `man`.
- Optional AI assistant (Ollama, Claude, OpenAI-compatible) with an approval-gated agent and command risk classifier.
- Security: mandatory 2FA (TOTP, passkeys), recovery codes, lockouts, CSRF/origin checks, strict CSP, AES-256-GCM encrypted secrets, Cloudflare Access JWT validation, IP and SSH-target allowlists, audit log, session recordings.
- Deployment: hardened Docker image, Compose stack with Cloudflare Tunnel, Cloudflare setup script, backups, CI.
