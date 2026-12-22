/**
 * Heuristic shell command risk classifier.
 *
 *  - read:      inspects state only (eligible for optional auto-approval of AI commands)
 *  - write:     changes state — always needs explicit approval
 *  - dangerous: destructive / hard to undo — needs a second, explicit confirmation
 *
 * This is a guard rail for humans approving AI suggestions, not a sandbox: it
 * errs on the side of "write" whenever it cannot prove a command is read-only.
 */
export type Risk = 'read' | 'write' | 'dangerous';

export interface Classification {
  risk: Risk;
  reasons: string[];
}

const DANGEROUS: [RegExp, string][] = [
  [/\brm\s+.*--no-preserve-root/, 'rm --no-preserve-root'],
  [/\bmkfs(\.\w+)?\b/, 'formats a filesystem'],
  [/\bwipefs\b/, 'wipes filesystem signatures'],
  [/\bdd\b[^|;&]*\bof=\/dev\//, 'dd writing to a raw device'],
  [/>\s*\/dev\/(sd|nvme|hd|vd|xvd|mmcblk|md|dm-)/, 'redirect onto a raw block device'],
  [/\b(shred|blkdiscard)\b/, 'irreversibly destroys data'],
  [/\b(fdisk|sfdisk|gdisk|sgdisk|parted|cfdisk)\b(?![^|;&]*\s-l\b)/, 'partition table editor'],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, 'fork bomb'],
  [/\b(shutdown|poweroff|halt|reboot|kexec)\b/, 'shuts down or reboots the machine'],
  [/\binit\s+[06]\b/, 'shuts down or reboots the machine'],
  [/\bsystemctl\s+(--\S+\s+)*(reboot|poweroff|halt|kexec|rescue|emergency|isolate)\b/, 'changes system power state'],
  [/\b(zpool\s+(destroy|labelclear)|zfs\s+destroy)\b/, 'destroys ZFS data'],
  [/\b(lvremove|vgremove|pvremove|mdadm\s+--zero-superblock)\b/, 'removes storage volumes'],
  [/\bdocker\s+(system|volume|image|container|network)\s+prune\b.*(-a|--all|--volumes|-f)/, 'prunes Docker data'],
  [/\bdocker\s+volume\s+rm\b/, 'deletes Docker volumes'],
  [/\b(qm|pct)\s+destroy\b/, 'destroys a Proxmox VM/container'],
  [/\bvirsh\s+(undefine|destroy)\b/, 'removes or kills a VM'],
  [/\b(iptables|ip6tables)\s+(-F|--flush|-X|-P\s+\w+\s+DROP)/, 'flushes firewall rules (may cut your access)'],
  [/\bnft\s+flush\s+ruleset\b/, 'flushes firewall rules (may cut your access)'],
  [/\bufw\s+(reset|--force\s+reset)\b/, 'resets the firewall'],
  [/\b(userdel|deluser)\b/, 'deletes a user'],
  [/\bchmod\s+(-[a-zA-Z]*R[a-zA-Z]*\s+)\S+\s+\/(\s|$)/, 'recursive permission change on /'],
  [/\bchown\s+(-[a-zA-Z]*R[a-zA-Z]*\s+)\S+\s+\/(\s|$)/, 'recursive ownership change on /'],
  [/\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/, 'pipes a remote script straight into a shell'],
  [/\bcrontab\s+(\S+\s+)*-[a-zA-Z]*r\b/, 'deletes the crontab'],
  [/\bkill(all)?\s+(-9\s+|-KILL\s+|-s\s+KILL\s+)?1(\s|$)/, 'kills PID 1'],
  [/>\s*\/etc\/(passwd|shadow|sudoers|fstab|ssh\/sshd_config)\b/, 'overwrites a critical config file'],
  [/\bmv\s+\/(bin|boot|etc|lib\w*|sbin|usr|var)\b/, 'moves a system directory'],
  [/\bsshd?_config\b.*\b(PasswordAuthentication|PermitRootLogin|AllowUsers)\b.*>/, 'changes SSH access settings'],
  [/\bpasswd\s+(-d|--delete)\b/, 'removes a password'],
  [/\bgit\s+push\s+.*(--force|-f)\b/, 'force-pushes git history'],
];

/** A rule gets the argument string (everything after the program name) and the same string split into words. */
type Rule = RegExp | true | ((args: string, words: string[]) => boolean);

/** Words that start with "-" (options), in order. */
const opts = (w: string[]) => w.filter((x) => x.startsWith('-'));
/** Words that are not options. Rough: an option's value counts as positional, which errs towards "write". */
const positional = (w: string[]) => w.filter((x) => !x.startsWith('-'));
/** True when a short-option cluster such as -sSLo contains one of the letters. */
const shortHas = (w: string[], letters: string) =>
  w.some((x) => /^-[A-Za-z0-9]+$/.test(x) && [...x.slice(1)].some((c) => letters.includes(c)));
/** True when any word is one of the long options, alone, as --opt=value, or abbreviated (GNU tools accept --outp for --output). */
const longHas = (w: string[], names: string[]) =>
  w.some((x) => {
    const m = /^--([^=]+)/.exec(x);
    return !!m && names.some((n) => n.startsWith(m[1]));
  });
const none = (re: RegExp): RegExp => new RegExp(`^(?!.*(?:^|\\s)(?:${re.source}))`);

/** awk programs can call system(), getline from a command, or print into files and pipes. */
function awkReadOnly(args: string, w: string[]): boolean {
  if (longHas(w, ['file', 'include', 'load', 'exec', 'inplace']) || shortHas(w, 'fiElv')) return false;
  return !/system|getline|fflush|close\s*\(|@load|@include|[|>]/.test(args);
}

/** sed scripts can write files (w, W, s///w) and run commands (e, s///e). */
function sedReadOnly(_args: string, w: string[]): boolean {
  if (longHas(w, ['in-place', 'file']) || shortHas(w, 'if')) return false;
  for (const raw of positional(w)) {
    const s = raw.replace(/^['"]|['"]$/g, '');
    if (/(^|[;{}\n])\s*(\d+|\$|\/[^/]*\/)?(,(\d+|\$|\/[^/]*\/))?!?\s*[wWe](\s|$)/.test(s)) return false;
    if (/s(.)(?:\\.|(?!\1).)*\1(?:\\.|(?!\1).)*\1[gpiImM0-9]*[we]/.test(s)) return false;
  }
  return true;
}

function curlReadOnly(_args: string, w: string[]): boolean {
  if (shortHas(w, 'XdFTOoJcDKE')) return false;
  if (w.some((x) => /^-[XdFTOoJcDKE]/.test(x))) return false;
  return !longHas(w, [
    'request', 'data', 'data-raw', 'data-binary', 'data-urlencode', 'data-ascii', 'json', 'form', 'form-string', 'upload-file',
    'output', 'output-dir', 'remote-name', 'remote-name-all', 'remote-header-name', 'cookie-jar', 'dump-header', 'trace', 'trace-ascii',
    'libcurl', 'stderr', 'config', 'etag-save', 'hsts', 'alt-svc', 'create-dirs', 'post301', 'post302', 'post303', 'cert',
  ]);
}

/** wget only counts as read-only when it prints to stdout or just checks (--spider), and writes no log or files. */
function wgetReadOnly(args: string, w: string[]): boolean {
  if (longHas(w, ['post-data', 'post-file', 'body-data', 'body-file', 'method', 'output-file', 'append-output', 'directory-prefix', 'execute', 'recursive', 'mirror', 'save-cookies', 'input-file', 'backups'])) return false;
  if (shortHas(w, 'oaPerimNKkx')) return false;
  const toStdout = /(^|\s)(-[A-Za-z]*O\s*-(\s|$)|--output-document=-(\s|$)|--spider(\s|$))/.test(args);
  const otherO = /(^|\s)-[A-Za-z]*O\s*(?!-(\s|$))\S|--output-document=(?!-(\s|$))/.test(args);
  return toStdout && !otherO;
}

/** nc only for port checks (-z): no listening, no command execution. */
function ncReadOnly(_args: string, w: string[]): boolean {
  if (!shortHas(w, 'z')) return false;
  if (shortHas(w, 'lLekcoO') || longHas(w, ['exec', 'sh-exec', 'listen', 'output', 'keep-open'])) return false;
  return true;
}

/** Non-option words, skipping the value that follows each option listed in valueOpts. */
function operands(w: string[], valueOpts: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < w.length; i++) {
    if (valueOpts.includes(w[i])) i++;
    else if (!w[i].startsWith('-')) out.push(w[i]);
  }
  return out;
}

/** uniq IN OUT and xxd IN OUT write OUT: only one file operand is read-only. */
const uniqReadOnly = (_a: string, w: string[]) => operands(w, ['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']).length <= 1;
const xxdReadOnly = (_a: string, w: string[]) => operands(w, ['-c', '-g', '-l', '-n', '-o', '-s', '-cols', '-groupsize', '-len', '-name', '-seek']).length <= 1;

/** less can log its input to a file, load key bindings that run commands, and take commands after "+". */
const lessReadOnly = (_a: string, w: string[]) => !shortHas(w, 'oOk') && !longHas(w, ['log-file', 'LOG-FILE', 'lesskey-file', 'lesskey-src']) && !w.some((x) => /^(\+|-[oOk])/.test(x));
/** man runs the pager or browser it is told to. */
const manReadOnly = (_a: string, w: string[]) => !shortHas(w, 'HPC') && !longHas(w, ['html', 'pager', 'config-file']) && !w.some((x) => /^-[HPC]/.test(x));

/** Read-only programs; value = rule the arguments must pass (true = any arguments). */
const READ_ONLY: Record<string, Rule> = {
  ls: true, ll: true, la: true, dir: true, tree: none(/-o\b/), cat: true, tac: true, head: true, tail: true, less: lessReadOnly, more: true,
  grep: true, egrep: true, fgrep: true, rg: none(/--(pre|hostname-bin)(=|\s|$)/), ag: none(/--pager\b/), wc: true,
  sort: (_a, w) => !shortHas(w, 'o') && !longHas(w, ['output', 'compress-program']),
  uniq: uniqReadOnly, cut: true, tr: true, column: true,
  awk: awkReadOnly, gawk: awkReadOnly, mawk: awkReadOnly, jq: true, yq: (_a, w) => !shortHas(w, 'i') && !longHas(w, ['inplace']),
  diff: true, cmp: true, file: none(/-C\b|--compile\b/), stat: true, du: true, df: true, free: true, uptime: true,
  uname: true, hostname: (_a, w) => positional(w).length === 0 && !shortHas(w, 'Fb') && !longHas(w, ['file', 'boot']), hostnamectl: /^(status)?\s*$/,
  whoami: true, id: true, groups: true, w: true, who: true, last: true,
  lastlog: (_a, w) => !shortHas(w, 'CS') && !longHas(w, ['clear', 'set']),
  date: (_a, w) => !shortHas(w, 's') && !longHas(w, ['set']), cal: true, env: true, printenv: true, echo: true, printf: (_a, w) => !shortHas(w, 'v'), pwd: true, which: true, type: true,
  whereis: true, ps: true, pgrep: true, pstree: true, top: true, htop: true, btop: true, vmstat: true, iostat: true, mpstat: true,
  sar: (_a, w) => !shortHas(w, 'o'), nproc: true, lscpu: true, lsblk: true, blkid: true, lspci: true, lsusb: true, lsmod: true, lshw: none(/-dump\b/),
  dmidecode: none(/--dump-bin\b/), sensors: (_a, w) => !shortHas(w, 's') && !longHas(w, ['set']), findmnt: true, mount: /^$/,
  ip: /^(?!.*(?:^|\s)-(?:b|batch|force)\b)(-\S+\s+)*(a|addr|address|r|route|l|link|n|neigh|neighbour|rule|maddr|monitor)(\s+(s|sh|show|list|ls|lst|get)(\s.*)?)?\s*$/,
  ifconfig: /^(-a|\S+)?\s*$/, ss: (_a, w) => !shortHas(w, 'K') && !longHas(w, ['kill']), netstat: true, ping: true, ping6: true,
  traceroute: true, tracepath: true, mtr: true, dig: true, host: true, nslookup: true,
  resolvectl: /^((status|query|statistics)\b.*|(dns|domain)(\s+\S+)?\s*)$/, arp: (_a, w) => !shortHas(w, 'dsf') && !longHas(w, ['delete', 'set', 'file']),
  route: /^(-n)?$/,
  nmcli: /^(-\S+\s+)*((d|dev|device|c|con|connection|g|general)(\s+(s|show|status|list)(\s+\S+)*)?|(r|radio)(\s+(wifi|wwan|all))?)\s*$/,
  iwconfig: /^(\S+)?\s*$/,
  ethtool: /^((-[iSkagclmeTP]|--(show-\S+|statistics|driver|module-info|eeprom-dump|show-time-stamping|show-permaddr))\s+)?[\w.@:-]+\s*$/,
  journalctl: none(/--(vacuum-\S+|rotate|flush|sync|relinquish-var|smart-relinquish-var|setup-keys|update-catalog|new-id128|cursor-file)\b/),
  dmesg: (_a, w) => !shortHas(w, 'cCDEn') && !longHas(w, ['clear', 'read-clear', 'console-off', 'console-on', 'console-level']),
  systemctl: /^(--\S+\s+)*(status|show|list-units|list-unit-files|list-timers|list-sockets|list-dependencies|is-active|is-enabled|is-failed|cat|get-default)\b/,
  timedatectl: /^(status|show|list-timezones)?\s*$/,
  loginctl: /^((list-sessions|list-users|show-session|show-user|session-status|user-status)(\s+\S+)*)?\s*$/,
  docker: /^(?!.*\s(-o|--output)\b)(ps|images|logs|inspect|stats|top|port|version|info|events|history|diff|volume\s+(ls|inspect)|network\s+(ls|inspect)|image\s+(ls|inspect|history)|container\s+(ls|inspect|logs|top|stats|port|diff)|compose\s+(ps|logs|config|ls|images|top|version))\b/,
  podman: /^(ps|images|logs|inspect|stats|top|port|version|info)\b/,
  kubectl: /^(get|describe|logs|top|version|cluster-info|api-resources|explain|config\s+(view|get-contexts|current-context))\b/,
  helm: /^(list|ls|status|history|get|version|show)\b/,
  git: new RegExp(
    '^(?!.*(?:^|\\s)--output(?:=|\\s))(' +
      [
        '(status|log|diff|show|blame|rev-parse|describe|shortlog|ls-files)\\b.*',
        'branch(\\s+(-a|-r|-v|-vv|-l|--all|--remotes|--list|--show-current|--merged|--no-merged|--contains\\s+\\S+|--sort=\\S+|--format=\\S+|--color\\S*))*\\s*',
        'remote(\\s+(-v|--verbose|show\\s+\\S+|get-url\\s+\\S+))*\\s*',
        'tag(\\s+(-l|--list|-n\\d*|--sort=\\S+|--contains\\s+\\S+|--points-at\\s+\\S+))*(\\s+\\S+)?\\s*',
        'config\\s+(--get|--get-all|-l|--list)\\b.*',
      ].join('|') +
      ')$',
  ),
  zpool: /^(status|list|iostat|get|history)\b/, zfs: /^(list|get)\b/, btrfs: /^(filesystem\s+(show|df|usage)|subvolume\s+(list|show)|device\s+stats|scrub\s+status)\b/,
  smartctl: (a, w) => /^(-[aHix]|--all|--health|--info|--xall|--scan)/.test(a) && !shortHas(w, 'stoSXg') && !longHas(w, ['set', 'test', 'smart', 'offlineauto', 'saveauto', 'abort']),
  nvme: /^(list|smart-log)\b/,
  mdadm: /^(--detail|-D|--examine|-E|--query|-Q)\b(?!.*\s(-[frSaAGCB]\b|--(fail|remove|add|re-add|zero-superblock|stop|grow|run|readonly|readwrite|create|assemble|build|manage)))/,
  lvs: true, vgs: true, pvs: true, lvdisplay: true, vgdisplay: true, pvdisplay: true,
  qm: /^(list|status|config|pending)\b/, pct: /^(list|status|config)\b/, pvesh: /^get\b/, pveversion: true, virsh: /^(list|dominfo|domstate|net-list|pool-list|vol-list|nodeinfo|version)\b/,
  apt: /^(list|show|search|policy)\b/, 'apt-cache': true, dpkg: /^(-l|-L|-s|-S|--list|--status|--search|--listfiles)\b/, rpm: /^-q/,
  dnf: /^(list|info|search|repolist|check-update)\b|^history(\s+(list|info)(\s+\S+)*)?\s*$/,
  yum: /^(list|info|search|repolist|check-update)\b/, pacman: /^-Q/, apk: /^(info|list|search|version)\b/, snap: /^(list|info|find|services)\b/, flatpak: /^(list|info|search)\b/,
  crontab: /^-l(\s+-u\s+\S+)?\s*$/, getent: true, realpath: true, readlink: true, basename: true, dirname: true, md5sum: true, sha1sum: true, sha256sum: true,
  base64: true, xxd: xxdReadOnly, hexdump: true, od: true, strings: true, nl: true, fold: true, fmt: true, seq: true, test: true, '[': true, true: true,
  openssl: /^(x509|s_client|version|ciphers|crl|req\s+.*-noout)\b(?!.*(?:^|\s)-(out|keyout|sess_out|keylogfile|writerand|msgfile|key_out|req_out)\b)/,
  curl: curlReadOnly, wget: wgetReadOnly, nc: ncReadOnly,
  nmap: (_a, w) => !w.some((x) => /^-o[NXSGA]?/.test(x) || x === '-sC' || x === '-A') && !longHas(w, ['script', 'resume', 'datadir', 'servicedb', 'versiondb', 'stylesheet', 'append-output']),
  tcpdump: (a, w) => /(^|\s)-c\s*\d+/.test(a) && !shortHas(w, 'wzWCGZ') && !longHas(w, ['relinquish-privileges']),
  iperf3: /^-c\b(?!.*(?:^|\s)(-F|--file|--logfile|--pidfile|-I)\b)/,
  'docker-compose': /^(ps|logs|config|images|top|version)\b/, tmux: /^(ls|list-sessions|list-windows|info)\b/, screen: /^-ls\b/,
  find: none(/-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)\b/), locate: true, man: manReadOnly, help: true, tldr: true, sudo: true, watch: true,
  'nvidia-smi': none(/-(r|pm|pl|c|e|ac|rac|acp|lgc|rgc|lmc|rmc|am|caa|mig|cc|f)\b|--(gpu-reset|persistence-mode|power-limit|compute-mode|ecc-config|applications-clocks|lock-gpu-clocks|reset-gpu-clocks|lock-memory-clocks|reset-memory-clocks|auto-boost-default|auto-boost-permission|multi-instance-gpu|cuda-clocks|filename)\b/),
  upsc: true, ipmitool: /^(sdr|sensor|sel\s+list|chassis\s+status|fru|lan\s+print|mc\s+info)\b/,
  timeout: true, xargs: true, sed: sedReadOnly, tee: /^\/dev\/null$/,
};

/** Environment assignments that only change formatting. Anything else (PATH, LD_PRELOAD, PAGER, GIT_*…) can change what runs. */
const SAFE_ENV = /^(LANG|LANGUAGE|LC_[A-Z]+|TZ|COLUMNS|LINES|TERM|NO_COLOR|SYSTEMD_COLORS)$/;

/**
 * Options that take a value, per wrapper. Anything not listed is treated as a flag with no value.
 * Getting this wrong lets a wrapper option "eat" the real program name (sudo -n rm ls → "ls").
 */
const WRAPPER_OPTS_WITH_VALUE: Record<string, Set<string>> = {
  sudo: new Set(['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-r', '-t', '-U']),
  doas: new Set(['-u', '-C']),
  nice: new Set(['-n']),
  ionice: new Set(['-c', '-n', '-p', '-P', '-u']),
  timeout: new Set(['-k', '-s']),
  watch: new Set(['-n', '-q']),
  xargs: new Set(['-a', '-d', '-E', '-e', '-I', '-i', '-L', '-l', '-n', '-P', '-s']),
  env: new Set(['-u', '-C']),
  time: new Set(['-f']),
  stdbuf: new Set(['-i', '-o', '-e']),
  command: new Set(),
  builtin: new Set(),
  exec: new Set(['-a']),
  nohup: new Set(),
};

/** Wrapper options that change what runs or write files: the whole command is then "write". */
const WRAPPER_UNSAFE: Record<string, RegExp> = {
  sudo: /^(-e|--edit|-i|--login|-s|--shell|-E|--preserve-env(=.*)?|-b|--background|-D|--chdir(=.*)?|-R|--chroot(=.*)?)$/,
  env: /^(-S|--split-string(=.*)?|-C|--chdir(=.*)?)$/,
  time: /^(-o|--output(=.*)?|-a|--append)$/,
  xargs: /^(-a|--arg-file(=.*)?)$/,
};

const WRAPPERS = new Set(Object.keys(WRAPPER_OPTS_WITH_VALUE));

/** Split on shell control operators outside quotes. Returns segments and the operators between them. */
export function splitCommand(cmd: string): { segments: string[]; pipesInto: string[] } {
  const segments: string[] = [];
  const pipesInto: string[] = [];
  let cur = '';
  let q: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q) {
      cur += c;
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < cmd.length) cur += cmd[++i];
      continue;
    }
    if (c === '\\' && i + 1 < cmd.length) {
      cur += c + cmd[++i];
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      segments.push(cur);
      cur = '';
      i++;
      continue;
    }
    // `>|` is a clobbering redirect, not a pipe: keep it in the segment so hasWriteRedirect sees it.
    if (c === '|' && cmd[i - 1] === '>') {
      cur += c;
      continue;
    }
    if (c === '|' || c === ';' || c === '\n' || (c === '&' && cmd[i + 1] !== '>' && cmd[i - 1] !== '>')) {
      segments.push(cur);
      if (c === '|') pipesInto.push(String(segments.length));
      cur = '';
      continue;
    }
    cur += c;
  }
  segments.push(cur);
  return { segments: segments.map((s) => s.trim()).filter(Boolean), pipesInto };
}

/** Split an argument string into words, keeping quoted parts together (quotes are kept). */
export function words(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q: '"' | "'" | null = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      cur += c;
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i];
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      cur += c;
      continue;
    }
    if (c === '\\' && i + 1 < s.length) {
      cur += c + s[++i];
      continue;
    }
    if (/\s/.test(c)) {
      if (cur) out.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

/** A word as the program receives it: without the shell's quotes and backslashes. */
function unquote(word: string): string {
  return word.replace(/\$?'([^']*)'|\$?"((?:\\.|[^"\\])*)"|\\(.)/gs, (_m, single, double, esc) => single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? esc);
}

/** Shell syntax that builds words we cannot see: ${x:--delete}, {-print,-delete}, $'\x2d…'. */
function buildsWords(seg: string): boolean {
  // Blank out plain quoted strings, but keep $'…' (its escapes) and expansions inside double quotes.
  const s = seg.replace(/\\.|\$'(?:\\.|[^'\\])*'|'[^']*'|"(?:\\.|[^"\\])*"/gs, (m) => (m[0] === "'" || m[0] === '\\' ? '_' : m[0] === '"' ? m.replace(/[{,]-/g, '_') : m));
  return /\$\{\w+[^\w}]|\$'[^']*\\|\{(?:[^{}\s]*,)?-/.test(s);
}

interface Stripped {
  inner: string;
  /** Set when a leading env assignment or a wrapper option can change what actually runs. */
  unsafe?: string;
}

function stripWrappers(seg: string): Stripped {
  let s = seg.trim();
  let unsafe: string | undefined;
  // Leading env assignments: FOO=bar BAZ="x y" cmd
  for (;;) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S*)\s+/.exec(s);
    if (!m) break;
    if (!SAFE_ENV.test(m[1])) unsafe ??= `sets ${m[1]}, which can change what runs`;
    s = s.slice(m[0].length);
  }
  for (;;) {
    const m = /^(\S+)\s*/.exec(s);
    if (!m || !WRAPPERS.has(m[1])) break;
    const w = m[1];
    const withValue = WRAPPER_OPTS_WITH_VALUE[w];
    s = s.slice(m[0].length);
    // Drop the wrapper's own options. Only the options listed as taking a value consume the next word.
    for (;;) {
      if (/^--(\s|$)/.test(s)) {
        s = s.replace(/^--\s*/, '');
        break;
      }
      const o = /^(-{1,2}[A-Za-z][\w-]*)(=\S+)?\s*/.exec(s);
      if (!o) break;
      if (WRAPPER_UNSAFE[w]?.test(o[1] + (o[2] ?? ''))) unsafe ??= `${w} ${o[1]} can change what runs`;
      s = s.slice(o[0].length);
      if (withValue.has(o[1]) && !o[2]) s = s.replace(/^\S+\s*/, '');
    }
    if ((w === 'timeout' || w === 'nice') && /^\d+(\.\d+)?[smhd]?(\s|$)/.test(s)) s = s.replace(/^\S+\s*/, '');
    // Assignments after env: env FOO=bar cmd
    if (w === 'env') {
      for (;;) {
        const a = /^([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S*)\s*/.exec(s);
        if (!a) break;
        if (!SAFE_ENV.test(a[1])) unsafe ??= `sets ${a[1]}, which can change what runs`;
        s = s.slice(a[0].length);
      }
    }
  }
  return { inner: s, unsafe };
}

const CRITICAL_RM_TARGET =
  /^("|')?(\/|\/\*|~\/?|~\/\*|\$HOME\/?|\*|\.\.?\/?|\/(bin|boot|dev|etc|home|lib\w*|mnt|media|opt|proc|root|sbin|srv|sys|usr|var)(\/[^/\s]*)?\/?)("|')?$/;

/** Recursive rm aimed at /, ~, *, or a top-level system directory (or one level below it). */
function dangerousRm(segment: string): string | null {
  const { inner } = stripWrappers(segment);
  // Read it as typed and as rm gets it: rm "-rf" / counts, and an unclosed quote must not hide the target.
  return criticalRm(inner.split(/\s+/)) ?? criticalRm(words(inner).map(unquote));
}

function criticalRm(parts: string[]): string | null {
  if (parts[0]?.replace(/^.*\//, '') !== 'rm') return null;
  const args = parts.slice(1);
  const recursive = args.some((a) => /^-[a-zA-Z]*[rR]/.test(a) || a === '--recursive');
  if (!recursive) return null;
  let endOfFlags = false;
  for (const a of args) {
    if (a === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && a.startsWith('-')) continue;
    if (CRITICAL_RM_TARGET.test(a)) return `recursive delete of ${a}`;
  }
  return null;
}

function hasWriteRedirect(seg: string): boolean {
  // Remove quoted strings, then look for > or >> not targeting /dev/null or fd duplication.
  const unquoted = seg.replace(/"(\\.|[^"])*"|'[^']*'/g, '""');
  const re = /(\d?|&)>(?:>|\|)?\s*(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(unquoted))) {
    const target = m[2];
    // `>&2` and `>&-` duplicate or close a descriptor; `>&name` writes a file called name.
    if (target === '/dev/null' || /^&(\d+|-)$/.test(target) || /^\|?\/dev\/null$/.test(target)) continue;
    return true;
  }
  return false;
}

export function classifyCommand(command: string): Classification {
  const cmd = command.trim();
  const reasons: string[] = [];
  if (!cmd) return { risk: 'read', reasons: [] };

  for (const [re, why] of DANGEROUS) if (re.test(cmd)) reasons.push(why);
  for (const seg of splitCommand(cmd).segments) {
    const why = dangerousRm(seg);
    if (why) reasons.push(why);
  }
  if (reasons.length) return { risk: 'dangerous', reasons: [...new Set(reasons)] };

  // Command substitution (but not $(( arithmetic )) ) can hide anything.
  if (/`|\$\((?!\()/.test(cmd.replace(/'[^']*'/g, ''))) return { risk: 'write', reasons: ['uses command substitution'] };
  if (/<\(|>\(/.test(cmd)) return { risk: 'write', reasons: ['uses process substitution'] };

  const { segments } = splitCommand(cmd);
  for (const seg of segments) {
    if (buildsWords(seg)) return { risk: 'write', reasons: ['uses shell expansion that can hide options'] };
    if (hasWriteRedirect(seg)) return { risk: 'write', reasons: ['redirects output into a file'] };
    const { inner, unsafe } = stripWrappers(seg);
    if (unsafe) return { risk: 'write', reasons: [unsafe] };
    const m = /^(\S+)\s*(.*)$/s.exec(inner);
    if (!m) continue;
    // A program given by path only counts as the real one when it lives in a system bin directory.
    if (m[1].includes('/') && !/^\/(usr\/)?(local\/)?s?bin\/[^/]+$/.test(m[1])) {
      return { risk: 'write', reasons: [`runs ${m[1]} by path`] };
    }
    const prog = m[1].replace(/^.*\//, '');
    const args = m[2].trim();
    if (/^(ba|z|da|k|fi)?sh$|^python\d?$|^perl$|^ruby$|^node$|^eval$|^source$|^\.$/.test(prog)) {
      return { risk: 'write', reasons: [`runs an interpreter (${prog})`] };
    }
    const rule = READ_ONLY[prog];
    if (!rule) return { risk: 'write', reasons: [`${prog} may change state`] };
    const passes = (w: string[], a: string) => rule === true || (typeof rule === 'function' ? rule(a, w) : rule.test(a));
    // Check the arguments as typed and as the program gets them: find . "-delete" deletes too.
    const raw = words(args);
    const plain = raw.map(unquote);
    if (!passes(raw, args) || !passes(plain, plain.join(' '))) return { risk: 'write', reasons: [`${prog} ${args.split(/\s+/)[0] ?? ''} may change state`.trim()] };
  }
  return { risk: 'read', reasons: [] };
}
