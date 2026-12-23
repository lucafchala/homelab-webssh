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
/** True when a short-option cluster contains one of the letters, with or without a value glued on (-sSLo, -so/tmp/x). */
const shortHas = (w: string[], letters: string) =>
  w.some((x) => [...(/^-([A-Za-z0-9]+)/.exec(x)?.[1] ?? '')].some((c) => letters.includes(c)));
/** True when any word is one of the long options, alone, as --opt=value, or abbreviated (GNU tools accept --outp for --output). */
const longHas = (w: string[], names: string[]) =>
  w.some((x) => {
    const m = /^--([^=]+)/.exec(x);
    return !!m && names.some((n) => n.startsWith(m[1]));
  });
const none = (re: RegExp): RegExp => new RegExp(`^(?!.*(?:^|\\s)(?:${re.source}))`);

/** awk programs can call system(), getline from a command, or print into files and pipes. */
function awkReadOnly(args: string, w: string[]): boolean {
  if (longHas(w, ['file', 'include', 'load', 'exec', 'inplace', 'dump-variables', 'pretty-print', 'profile']) || shortHas(w, 'fiElvodp')) return false;
  // "@" covers @load, @include and gawk's indirect calls: f = "sys" "tem"; @f("…").
  return !/system|getline|fflush|close\s*\(|[@|>]/.test(args);
}

/** A pattern up to its delimiter. "[/]" holds the delimiter without ending the pattern: that does not match, so it is not read-only. */
const sedPattern = (end: string) => String.raw`(?:\\.|\[(?:(?!${end})[^\]\\\n])*\]|(?!${end})[^\\\n[])*`;
const SED_ADDR = String.raw`(?:\d+(?:~\d+)?|\$|\/${sedPattern('/')}\/[IM]?)`;
const SED_COMMAND = new RegExp(
  String.raw`^\s*(?:${SED_ADDR}(?:\s*,\s*[+~]?${SED_ADDR})?\s*!?\s*)?(?:[pdq=nNgGhHxDPl]|([sy])([^\s\\\w[\]])${sedPattern('\\2')}\2(?:\\.|(?!\2)[^\\\n])*\2[gpiIM0-9]*)?\s*(?:[;\n]|$)`,
);

/** sed scripts can write files (w, W, s///w) and run commands (e, s///e), so only commands known to be harmless pass. */
function sedReadOnly(_args: string, w: string[]): boolean {
  const scripts: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if (/^-[nErsuz]+$/.test(x) || /^--(quiet|silent|posix|debug|null-data|regexp-extended|separate|unbuffered)$/.test(x)) continue;
    if (/^-[nErsuz]*e$/.test(x) || x === '--expression') scripts.push(w[++i] ?? '');
    else if (x.startsWith('--expression=')) scripts.push(x.slice(13));
    else if (x.startsWith('-') && x !== '-') return false;
    else rest.push(x);
  }
  if (!scripts.length) scripts.push(rest.shift() ?? '');
  return scripts.every((script) => {
    for (let left = script; left.trim(); ) {
      const m = SED_COMMAND.exec(left);
      if (!m || !m[0]) return false;
      left = left.slice(m[0].length);
    }
    return true;
  });
}

function curlReadOnly(args: string, w: string[]): boolean {
  if (shortHas(w, 'XdFTOoJcDKEQ')) return false;
  // --write-out '%output{file}' writes a file, and a format read from a file can hold it too.
  if (/%output/.test(args) || /(^|\s)(-\w*w|--write-out)[\s=]*@/.test(args)) return false;
  // gopher:// and friends send raw bytes to any TCP service.
  if (w.some((x) => /^(?!https?:|ftps?:|file:)[a-z][a-z0-9+.-]*:\/\//i.test(x))) return false;
  // --expand-output, --expand-data… are the same options with variables.
  if (w.some((x) => /^--(ex|var)/.test(x))) return false;
  return !longHas(w, [
    'request', 'data', 'data-raw', 'data-binary', 'data-urlencode', 'data-ascii', 'json', 'form', 'form-string', 'upload-file',
    'output', 'output-dir', 'remote-name', 'remote-name-all', 'remote-header-name', 'cookie-jar', 'dump-header', 'trace', 'trace-ascii',
    'libcurl', 'stderr', 'config', 'etag-save', 'hsts', 'alt-svc', 'create-dirs', 'post301', 'post302', 'post303', 'cert', 'quote', 'engine', 'mail-from', 'mail-rcpt',
  ]);
}

/** wget only counts as read-only when it prints to stdout or just checks (--spider), and writes no log or files. */
function wgetReadOnly(_args: string, w: string[]): boolean {
  if (
    longHas(w, [
      'post-data', 'post-file', 'body-data', 'body-file', 'method', 'output-file', 'append-output', 'directory-prefix', 'execute', 'recursive', 'mirror',
      'save-cookies', 'input-file', 'backups', 'background', 'config', 'warc-file', 'rejected-log', 'use-askpass', 'hsts-file',
    ])
  )
    return false;
  if (shortHas(w, 'oaPerimNKkxb')) return false;
  let toStdout = false;
  for (let i = 0; i < w.length; i++) {
    const o = /^-[A-Za-z]*O(.*)$/s.exec(w[i]) ?? /^--output-d[a-z-]*(?:=(.*))?$/s.exec(w[i]);
    if (o) {
      if ((o[1] || w[++i]) !== '-') return false;
      toStdout = true;
    } else if (w[i] === '--spider') toStdout = true;
  }
  return toStdout;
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
    else if (w[i] === '--') return out.concat(w.slice(i + 1));
    else if (w[i] === '-' || !w[i].startsWith('-')) out.push(w[i]);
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

/** rpm runs programs with --pipe and evaluates macros, so only plain query options pass. */
const rpmReadOnly = (_a: string, w: string[]) =>
  /^-q[ailpfRcdsvg]*$/.test(w[0] ?? '') &&
  opts(w).every((x) => /^-[qailpfRcdsvg]+$/.test(x) || /^--(all|file|package|info|list|last|changelog|provides|requires|conflicts|obsoletes|scripts|state|docfiles|configfiles|whatprovides|whatrequires|qf|queryformat)(=.*)?$/s.test(x));
/** date sets the clock when given a bare operand (MMDDhhmm) or -s. */
const dateReadOnly = (_a: string, w: string[]) =>
  !shortHas(w.filter((x) => !/^-I/.test(x)), 's') && !longHas(w, ['set']) && operands(w, ['-d', '-r', '-f', '-ud', '--date', '--reference', '--file']).every((x) => x.startsWith('+'));
/** find: the actions that delete, run something or write a file. */
const findReadOnly = (_a: string, w: string[]) => !w.some((x) => /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(x));
/** test -v 'a[$(cmd)]' runs cmd even inside single quotes. */
const testReadOnly = (a: string) => !/`|\$\(/.test(a);
const JOURNAL_WRITES = ['vacuum-size', 'vacuum-files', 'vacuum-time', 'rotate', 'flush', 'sync', 'relinquish-var', 'smart-relinquish-var', 'setup-keys', 'update-catalog', 'new-id128', 'cursor-file'];
/** apt options can point it at other configuration and programs. */
const APT = /^(list|show|search|policy|showpkg|depends|rdepends|madison|stats|pkgnames)\b/;
const aptReadOnly = (a: string, w: string[]) => APT.test(a) && !shortHas(w, 'oc') && !longHas(w, ['option', 'config-file']);
const lvmReadOnly = (_a: string, w: string[]) => !longHas(w, ['config', 'configtype', 'profile', 'commandprofile', 'metadataprofile']);

/** Read-only programs; value = rule the arguments must pass (true = any arguments). */
const READ_ONLY: Record<string, Rule> = {
  ls: true, ll: true, la: true, dir: true, tree: (_a, w) => !shortHas(w, 'oR'), cat: true, tac: true, head: true, tail: true, less: lessReadOnly, more: true,
  grep: true, egrep: true, fgrep: true, rg: none(/--(pre|hostname-bin)(=|\s|$)/), ag: none(/--pager\b/), wc: true,
  sort: (_a, w) => !shortHas(w, 'o') && !longHas(w, ['output', 'compress-program']),
  uniq: uniqReadOnly, cut: true, tr: true, column: true,
  awk: awkReadOnly, gawk: awkReadOnly, mawk: awkReadOnly, jq: true, yq: (_a, w) => !shortHas(w, 'is') && !longHas(w, ['inplace', 'in-place', 'split-exp']),
  diff: true, cmp: true, file: (_a, w) => !shortHas(w, 'C') && !longHas(w, ['compile']), stat: true, du: true, df: true, free: true, uptime: true,
  uname: true, hostname: (_a, w) => positional(w).length === 0 && !shortHas(w, 'Fb') && !longHas(w, ['file', 'boot']), hostnamectl: /^(status)?\s*$/,
  whoami: true, id: true, groups: true, w: true, who: true, last: true,
  lastlog: (_a, w) => !shortHas(w, 'CS') && !longHas(w, ['clear', 'set']),
  date: dateReadOnly, cal: true, printenv: true, echo: true, printf: (_a, w) => !shortHas(w, 'v'), pwd: true, which: true, type: true,
  whereis: true, ps: true, pgrep: true, pstree: true, top: true, htop: true, btop: true, vmstat: true, iostat: true, mpstat: true,
  sar: (_a, w) => !shortHas(w, 'o'), nproc: true, lscpu: true, lsblk: true, blkid: true, lspci: true, lsusb: true, lsmod: true, lshw: none(/-dump\b/),
  dmidecode: none(/--dump-bin\b/), sensors: (_a, w) => !shortHas(w, 's') && !longHas(w, ['set']), findmnt: true, mount: /^$/,
  ip: /^(?!.*(?:^|\s)-(?:b|batch|force)\b)(-\S+\s+)*(a|addr|address|r|route|l|link|n|neigh|neighbour|rule|maddr|monitor)(\s+(s|sh|show|list|ls|lst|get)(\s.*)?)?\s*$/,
  ifconfig: /^(-a|\S+)?\s*$/, ss: (_a, w) => !shortHas(w, 'KD') && !longHas(w, ['kill', 'diag']), netstat: true, ping: true, ping6: true,
  traceroute: true, tracepath: true, mtr: true, dig: true, host: true, nslookup: true,
  resolvectl: /^((status|query|statistics)\b.*|(dns|domain)(\s+\S+)?\s*)$/, arp: (_a, w) => !shortHas(w, 'dsf') && !longHas(w, ['delete', 'set', 'file']),
  route: /^(-n)?$/,
  nmcli: /^(-\S+\s+)*((d|dev|device|c|con|connection|g|general)(\s+(s|show|status|list)(\s+\S+)*)?|(r|radio)(\s+(wifi|wwan|all))?)\s*$/,
  iwconfig: /^(\S+)?\s*$/,
  ethtool: /^((-[iSkagclmeTP]|--(show-\S+|statistics|driver|module-info|eeprom-dump|show-time-stamping|show-permaddr))\s+)?[\w.@:-]+\s*$/,
  journalctl: (_a, w) => !longHas(w, JOURNAL_WRITES),
  dmesg: (_a, w) => !shortHas(w, 'cCDEn') && !longHas(w, ['clear', 'read-clear', 'console-off', 'console-on', 'console-level']),
  systemctl: /^((--(no-pager|user|system|all|full|plain|no-legend|failed|quiet)|--[\w-]+=\S+|-[alq])\s+)*(status|show|list-units|list-unit-files|list-timers|list-sockets|list-dependencies|is-active|is-enabled|is-failed|cat|get-default)\b/,
  timedatectl: /^(status|show|list-timezones)?\s*$/,
  loginctl: /^((list-sessions|list-users|show-session|show-user|session-status|user-status)(\s+\S+)*)?\s*$/,
  docker: (a, w) =>
    !shortHas(w, 'o') && !longHas(w, ['output']) &&
    /^(ps|images|logs|inspect|stats|top|port|version|info|events|history|diff|volume\s+(ls|inspect)|network\s+(ls|inspect)|image\s+(ls|inspect|history)|container\s+(ls|inspect|logs|top|stats|port|diff)|compose\s+(ps|logs|config|ls|images|top|version))\b/.test(a),
  podman: /^(ps|images|logs|inspect|stats|top|port|version|info)\b/,
  kubectl: (a, w) => !w.includes('dump') && !longHas(w, ['kubeconfig', 'output-directory', 'cache-dir']) && /^(get|describe|logs|top|version|cluster-info|api-resources|explain|config\s+(view|get-contexts|current-context))\b/.test(a),
  helm: /^(list|ls|status|history|get|version|show)\b/,
  git: new RegExp(
    '^(?!.*(?:^|\\s)--ou[a-z]*(?:=|\\s|$))(' +
      [
        '(status|log|diff|show|blame|rev-parse|describe|shortlog|ls-files)\\b.*',
        'branch(\\s+(-a|-r|-v|-vv|-l|--all|--remotes|--list|--show-current|--merged|--no-merged|--contains\\s+\\S+|--sort=\\S+|--format=\\S+|--color\\S*))*\\s*',
        'remote(\\s+(-v|--verbose|show\\s+\\S+|get-url\\s+\\S+))*\\s*',
        // A bare name creates a tag, so names only pass after -l.
        'tag(\\s+(-n\\d*|--sort=\\S+|--contains\\s+\\S+|--points-at\\s+\\S+))*(\\s+(-l|--list)(\\s+([^-\\s]\\S*|-n\\d*|--sort=\\S+))*)?\\s*',
        'config\\s+(--get|--get-all|-l|--list)\\b.*',
      ].join('|') +
      ')$',
  ),
  zpool: /^(status|list|iostat|get|history)\b/, zfs: /^(list|get)\b/, btrfs: /^(?!.*\s-(z|-reset)\b)(filesystem\s+(show|df|usage)|subvolume\s+(list|show)|device\s+stats|scrub\s+status)\b/,
  smartctl: (a, w) => /^(-[aHix]|--all|--health|--info|--xall|--scan)/.test(a) && !shortHas(w, 'stoSXg') && !longHas(w, ['set', 'test', 'smart', 'offlineauto', 'saveauto', 'abort']),
  nvme: /^(list|smart-log)\b/,
  mdadm: /^(--detail|-D|--examine|-E|--query|-Q)\b(?!.*\s(-[frSaAGCB]\b|--(fail|remove|add|re-add|zero-superblock|stop|grow|run|readonly|readwrite|create|assemble|build|manage)))/,
  lvs: lvmReadOnly, vgs: lvmReadOnly, pvs: lvmReadOnly, lvdisplay: lvmReadOnly, vgdisplay: lvmReadOnly, pvdisplay: lvmReadOnly,
  qm: /^(list|status|config|pending)\b/, pct: /^(list|status|config)\b/, pvesh: /^get\b/, pveversion: true, virsh: /^(?!.*[;\n])(list|dominfo|domstate|net-list|pool-list|vol-list|nodeinfo|version)\b/,
  apt: aptReadOnly, 'apt-cache': aptReadOnly, dpkg: /^(-l|-L|-s|-S|--list|--status|--search|--listfiles)\b/, rpm: rpmReadOnly,
  dnf: /^(list|info|search|repolist|check-update)\b|^history(\s+(list|info)(\s+\S+)*)?\s*$/,
  yum: /^(list|info|search|repolist|check-update)\b/, pacman: /^-Q/, apk: /^(info|list|search|version)\b/, snap: /^(list|info|find|services)\b/, flatpak: /^(list|info|search)\b/,
  crontab: /^-l(\s+-u\s+\S+)?\s*$/, getent: true, realpath: true, readlink: true, basename: true, dirname: true, md5sum: true, sha1sum: true, sha256sum: true,
  base64: true, xxd: xxdReadOnly, hexdump: true, od: true, strings: true, nl: true, fold: true, fmt: true, seq: true, test: testReadOnly, '[': testReadOnly, true: true,
  openssl: /^(x509|s_client|version|ciphers|crl|req\s+.*-noout)\b(?!.*(?:^|\s)-(out|keyout|sess_out|keylogfile|writerand|msgfile|key_out|req_out|engine|provider|provider-path|provider_path|config)\b)/,
  curl: curlReadOnly, wget: wgetReadOnly, nc: ncReadOnly,
  nmap: (_a, w) => !w.some((x) => /^-o[NXSGA]?/.test(x) || /^-s\w*C/.test(x) || x === '-A') && !longHas(w, ['script', 'resume', 'datadir', 'servicedb', 'versiondb', 'stylesheet', 'append-output']),
  tcpdump: (_a, w) => w.some((x, i) => /^-c\d+$/.test(x) || (x === '-c' && /^\d+$/.test(w[i + 1] ?? ''))) && !shortHas(w, 'wzWCGZ') && !longHas(w, ['relinquish-privileges']),
  iperf3: /^-c\b(?!.*(?:^|\s)(-F|--file|--logfile|--pidfile|-I)\b)/,
  'docker-compose': (a, w) => !shortHas(w, 'o') && !longHas(w, ['output']) && /^(ps|logs|config|images|top|version)\b/.test(a),
  // No -F: tmux formats run commands with #(…), and ";" starts another tmux command.
  tmux: /^(ls|list-sessions|list-windows|info)(\s+-a)?(\s+-t\s+[\w:.-]+)?\s*$/, screen: /^-ls\b/,
  find: findReadOnly, locate: true, man: manReadOnly, help: true, tldr: true,
  'nvidia-smi': none(/-(r|pm|pl|c|e|ac|rac|acp|lgc|rgc|lmc|rmc|am|caa|mig|cc|f)\b|--(gpu-reset|persistence-mode|power-limit|compute-mode|ecc-config|applications-clocks|lock-gpu-clocks|reset-gpu-clocks|lock-memory-clocks|reset-memory-clocks|auto-boost-default|auto-boost-permission|multi-instance-gpu|cuda-clocks|filename)\b/),
  upsc: true, ipmitool: /^(sdr(\s+(list|elist))?|sensor(\s+list)?|sel\s+(list|elist|info)|chassis\s+status|fru(\s+print(\s+\d+)?)?|lan\s+print(\s+\d+)?|mc\s+info)\s*$/,
  sed: sedReadOnly, tee: /^\/dev\/null$/,
};

/** Environment assignments that only change formatting. Anything else (PATH, LD_PRELOAD, PAGER, GIT_*…) can change what runs. */
const SAFE_ENV = /^(LANG|LANGUAGE|LC_[A-Z]+|TZ|COLUMNS|LINES|TERM|NO_COLOR|SYSTEMD_COLORS)$/;

interface Wrapper {
  /** Short options followed by a value, as letters. */
  value?: string;
  /** Short options that change what runs, touch other processes or write files. */
  unsafe?: string;
  /** Long options that are harmless; ":" at the end when they take a value. Any other long option is unsafe. */
  long?: string[];
}

/**
 * Programs that run the command given to them.
 * An option missing here lets the wrapper "eat" the real program name (sudo -n rm ls → "ls").
 */
const WRAPPERS: Record<string, Wrapper> = {
  sudo: { value: 'ughpCDRTrtU', unsafe: 'eisEbDR', long: ['non-interactive', 'user:', 'group:', 'list', 'validate'] },
  doas: { value: 'uC', unsafe: 'sC' },
  nice: { value: 'n', long: ['adjustment:'] },
  ionice: { value: 'cnpPu', unsafe: 'pPu', long: ['class:', 'classdata:', 'ignore'] },
  timeout: { value: 'ks', long: ['foreground', 'preserve-status', 'verbose', 'kill-after:', 'signal:'] },
  watch: { value: 'nq', unsafe: 'x', long: ['interval:', 'no-title', 'errexit', 'chgexit', 'color', 'precise', 'no-wrap'] },
  xargs: { value: 'adEILnPs', long: ['null', 'no-run-if-empty', 'max-args:', 'max-procs:', 'max-lines:', 'delimiter:', 'replace:', 'arg-file:', 'verbose'] },
  env: { value: 'uCS', unsafe: 'SC', long: ['ignore-environment', 'null', 'unset:'] },
  time: { value: 'fo', unsafe: 'oa', long: ['portability', 'verbose', 'format:'] },
  stdbuf: { value: 'ioe', long: ['input:', 'output:', 'error:'] },
  command: {},
  builtin: {},
  exec: { value: 'a', unsafe: 'a' },
  nohup: {},
};

/** One word of a command: as typed, and as the program receives it (without the shell's quotes and backslashes). */
interface Word {
  raw: string;
  text: string;
  /** Names of the variables expanded in it. */
  vars: string[];
  /** Has an unquoted *, ? or [. */
  glob: boolean;
  /** Has an unquoted brace expansion: {a,b} or {1..3}. */
  brace: boolean;
}

interface Segment {
  raw: string;
  words: Word[];
  /** Redirects to somewhere other than /dev/null or another descriptor. */
  writes: boolean;
}

interface Lexed {
  segments: Segment[];
  pipesInto: string[];
  /** Syntax that can hide what runs. Any entry makes the command "write". */
  hides: string[];
}

/** Variables a login session already has. Their value never looks like an option. */
const PLAIN_VARS = new Set(['HOME', 'USER', 'LOGNAME', 'PWD', 'HOSTNAME']);

/**
 * Read a command the way the shell does: comments, line continuations, quotes, redirects and operators.
 * Every check below works on this result, so nothing the shell would run can hide inside a word.
 */
function lex(cmd: string): Lexed {
  const segments: Segment[] = [];
  const pipesInto: string[] = [];
  const hides = new Set<string>();
  let words: Word[] = [];
  let raw = '';
  let writes = false;
  let word: Word | null = null;
  let braceFrom = -1;
  /** The redirect operator whose target is the next word. */
  let redirect: string | null = null;

  const cur = () => (word ??= { raw: '', text: '', vars: [], glob: false, brace: false });
  const add = (typed: string, text: string) => {
    const w = cur();
    w.raw += typed;
    w.text += text;
    raw += typed;
  };
  const endWord = () => {
    braceFrom = -1;
    if (!word) return;
    if (redirect !== null) {
      // >&2 and >&- duplicate or close a descriptor; >&name writes a file called name.
      const harmless = word.raw === '/dev/null' || (redirect.endsWith('&') && /^(\d+|-)$/.test(word.raw));
      if (redirect.includes('>') && !harmless) writes = true;
      redirect = null;
    } else words.push(word);
    word = null;
  };
  const endSegment = () => {
    endWord();
    redirect = null;
    if (raw.trim()) segments.push({ raw: raw.trim(), words, writes });
    words = [];
    raw = '';
    writes = false;
  };
  /** Handle the "$" or "`" at i. Returns the index of its last character. */
  const expansion = (i: number): number => {
    if (cmd[i] === '`') {
      hides.add('uses command substitution');
      add('`', '`');
      return i;
    }
    const rest = cmd.slice(i);
    // Only plain arithmetic: $((cmd) ) and $((a[$(cmd)])) are command substitutions in disguise.
    const arith = /^\$\(\([\w +*\/%-]*\)\)/.exec(rest);
    const name = /^\$(?:\{([A-Za-z_]\w*|\d+)\}|([A-Za-z_]\w*|[\d?#!$*@_-]))/.exec(rest);
    if (arith) {
      cur().vars.push('((');
      add(arith[0], arith[0]);
      return i + arith[0].length - 1;
    }
    if (name) {
      cur().vars.push(name[1] ?? name[2]);
      add(name[0], name[0]);
      return i + name[0].length - 1;
    }
    if (rest[1] === '(') hides.add('uses command substitution');
    else if (rest[1] === '{' || rest[1] === '[') hides.add('uses shell expansion that can hide options');
    add('$', '$');
    return i;
  };

  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === '\\') {
      const n = cmd[i + 1];
      if (n === undefined) hides.add('ends in a backslash');
      // Backslash + newline joins the lines: -del\<newline>ete is one word.
      else if (n !== '\n') add(c + n, n);
      i++;
    } else if (c === "'" || (c === '$' && cmd[i + 1] === "'")) {
      const ansi = c === '$';
      let j = i + (ansi ? 2 : 1);
      while (j < cmd.length && cmd[j] !== "'") j += ansi && cmd[j] === '\\' ? 2 : 1;
      if (ansi) hides.add('uses shell expansion that can hide options');
      if (j >= cmd.length) hides.add('has an unclosed quote');
      add(cmd.slice(i, j + 1), cmd.slice(i + (ansi ? 2 : 1), j));
      i = j;
    } else if (c === '"') {
      add(c, '');
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) {
          const n = cmd[++i];
          if (n !== '\n') add('\\' + n, '"\\$`'.includes(n) ? n : '\\' + n);
        } else if (cmd[i] === '$' || cmd[i] === '`') i = expansion(i);
        else add(cmd[i], cmd[i]);
      }
      if (i >= cmd.length) hides.add('has an unclosed quote');
      else add('"', '');
    } else if (c === '$' || c === '`') {
      i = expansion(i);
    } else if (c === '#' && !word) {
      while (i + 1 < cmd.length && cmd[i + 1] !== '\n') i++;
    } else if (c === '>' || c === '<' || (c === '&' && cmd[i + 1] === '>')) {
      const op = /^(&>>?|<<<|<<-?|<>|<&|>>|>&|>\||[<>])/.exec(cmd.slice(i))![0];
      // Digits stuck to the operator are the descriptor, not an argument.
      if (/^\d+$/.test((word as Word | null)?.raw ?? '')) word = null;
      endWord();
      if (cmd[i + op.length] === '(') hides.add('uses process substitution');
      if (/^<<-?$/.test(op)) hides.add('uses a here-document');
      redirect = op;
      raw += op;
      i += op.length - 1;
    } else if (c === '\n' || c === ';' || c === '|' || c === '&') {
      endSegment();
      if (c === '|' && cmd[i + 1] !== '|') pipesInto.push(String(segments.length));
      if ((c === '|' || c === '&') && cmd[i + 1] === c) i++;
    } else if (c === ' ' || c === '\t') {
      endWord();
      raw += c;
    } else {
      if (c === '(' || c === ')') hides.add('uses a subshell or function');
      // eslint-disable-next-line no-control-regex
      if (/[\x00-\x1f\x7f-\x9f]|(?![ ])\p{Z}|\p{Cf}/u.test(c)) hides.add('contains invisible characters');
      const w = cur();
      if (c === '*' || c === '?' || c === '[') w.glob = true;
      if (c === '{') braceFrom = i;
      if (c === '}' && braceFrom >= 0 && /,|\.\./.test(cmd.slice(braceFrom, i))) w.brace = true;
      add(c, c);
    }
  }
  endSegment();
  return { segments, pipesInto, hides: [...hides] };
}

/** Split on shell control operators outside quotes. Returns segments and the operators between them. */
export function splitCommand(cmd: string): { segments: string[]; pipesInto: string[] } {
  const { segments, pipesInto } = lex(cmd);
  return { segments: segments.map((s) => s.raw), pipesInto };
}

/** The name of a program given bare or in a system bin directory; null when it is somewhere else or not literal. */
function programName(w: Word): string | null {
  if (w.raw !== w.text || w.vars.length || (w.glob && w.raw !== '[') || w.brace) return null;
  if (w.raw.includes('/') && !/^\/(usr\/)?(local\/)?s?bin\/[^/]+$/.test(w.raw)) return null;
  return w.raw.replace(/^.*\//, '');
}

interface Stripped {
  inner: Word[];
  /** Set when a leading env assignment or a wrapper option can change what actually runs. */
  unsafe?: string;
  /** watch joins its arguments and gives them to sh -c. */
  shell?: boolean;
}

function stripWrappers(all: Word[]): Stripped {
  let w = all;
  let unsafe: string | undefined;
  // FOO=bar BAZ="x y" cmd
  const assignments = () => {
    for (let m; w.length > 1 && (m = /^([A-Za-z_]\w*)\+?=/.exec(w[0].raw)); w = w.slice(1)) {
      if (!SAFE_ENV.test(m[1])) unsafe ??= `sets ${m[1]}, which can change what runs`;
    }
  };
  assignments();
  while (w.length) {
    const name = programName(w[0]);
    const spec = name !== null && Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
    if (!name || !spec) break;
    w = w.slice(1);
    if (name === 'xargs') unsafe ??= 'xargs adds arguments we cannot see';
    while (w.length && /^-./.test(w[0].text)) {
      const o = w[0].text;
      w = w.slice(1);
      if (o === '--') break;
      if (o.startsWith('--')) {
        const [, opt, value] = /^--([^=]*)(=.*)?$/s.exec(o)!;
        const takesValue = spec.long?.includes(`${opt}:`);
        if (!takesValue && !spec.long?.includes(opt)) unsafe ??= `${name} --${opt} can change what runs`;
        if (takesValue && value === undefined) w = w.slice(1);
        continue;
      }
      for (let k = 1; k < o.length; k++) {
        if (spec.unsafe?.includes(o[k])) unsafe ??= `${name} -${o[k]} can change what runs`;
        if (!spec.value?.includes(o[k])) continue;
        if (k === o.length - 1) w = w.slice(1);
        break;
      }
    }
    if (name === 'timeout' && /^\d+(\.\d+)?[smhd]?$/.test(w[0]?.text ?? '')) w = w.slice(1);
    if (name === 'env') assignments();
    if (name === 'watch') return { inner: w, unsafe, shell: true };
  }
  return { inner: w, unsafe };
}

const CRITICAL_RM_TARGET =
  /^("|')?(\/|\/\*|~\/?|~\/\*|\$HOME\/?|\*|\.\.?\/?|\/(bin|boot|dev|etc|home|lib\w*|mnt|media|opt|proc|root|sbin|srv|sys|usr|var)(\/[^/\s]*)?\/?)("|')?$/;

const SHELL = /^(ba|z|da|k|fi)?sh$/;

/** Recursive rm aimed at /, ~, *, or a top-level system directory (or one level below it). */
function dangerousRm(seg: Segment): string | null {
  const { inner } = stripWrappers(seg.words);
  // Read it as typed and as rm gets it: rm "-rf" / counts, and an unclosed quote must not hide the target.
  return criticalRm(inner.map((w) => w.raw).join(' ').split(/\s+/)) ?? criticalRm(inner.map((w) => w.text));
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

/** Reasons a command is dangerous, looking inside sh -c "…" and watch "…" too. */
function dangers(cmd: string, depth = 0): string[] {
  const reasons: string[] = [];
  // Joined lines as well: mk\<newline>fs is mkfs.
  const joined = cmd.replace(/\\\n/g, '');
  for (const [re, why] of DANGEROUS) if (re.test(cmd) || re.test(joined)) reasons.push(why);
  // Line by line too, so a here-document or a stray quote cannot swallow the next command.
  for (const part of new Set([cmd, ...cmd.split('\n'), ...joined.split('\n')])) {
    for (const seg of lex(part).segments) {
      const why = dangerousRm(seg);
      if (why) reasons.push(why);
      if (depth >= 3) continue;
      const { inner, shell } = stripWrappers(seg.words);
      if (shell) reasons.push(...dangers(inner.map((w) => w.text).join(' '), depth + 1));
      else if (SHELL.test(inner[0]?.text.replace(/^.*\//, '') ?? '')) for (const w of inner.slice(1)) reasons.push(...dangers(w.text, depth + 1));
    }
  }
  return reasons;
}

export function classifyCommand(command: string): Classification {
  const cmd = command.trim();
  if (!cmd) return { risk: 'read', reasons: [] };
  const danger = dangers(cmd);
  if (danger.length) return { risk: 'dangerous', reasons: [...new Set(danger)] };
  const why = whyNotReadOnly(cmd);
  return why ? { risk: 'write', reasons: [why] } : { risk: 'read', reasons: [] };
}

/** The first reason a command may change something, or null when every part of it is known to only read. */
function whyNotReadOnly(cmd: string, depth = 0): string | null {
  const { segments, hides } = lex(cmd);
  if (hides.length) return hides[0];
  for (const seg of segments) {
    if (seg.writes) return 'redirects output into a file';
    const { inner, unsafe, shell } = stripWrappers(seg.words);
    if (unsafe) return unsafe;
    if (!inner.length) continue;
    if (shell) {
      if (depth || inner.some((w) => w.glob || w.brace || w.vars.length)) return 'watch runs its arguments in a shell';
      const why = whyNotReadOnly(inner.map((w) => w.text).join(' '), depth + 1);
      if (why) return why;
      continue;
    }
    const [head, ...args] = inner;
    const prog = programName(head);
    // A program given by path only counts as the real one when it lives in a system bin directory.
    if (prog === null) return head.raw.includes('/') ? `runs ${head.raw} by path` : `${head.raw} may change state`;
    if (SHELL.test(prog) || /^python\d?$|^perl$|^ruby$|^node$|^eval$|^source$|^\.$/.test(prog)) return `runs an interpreter (${prog})`;
    const rule = Object.hasOwn(READ_ONLY, prog) ? READ_ONLY[prog] : undefined;
    if (!rule) return `${prog} may change state`;
    if (rule === true) continue;
    // From here on the options matter, so the shell must not be able to add or change one.
    if (args.some((w) => w.brace || w.vars.some((v) => !PLAIN_VARS.has(v)))) return 'uses shell expansion that can hide options';
    // A file called -delete, or a second file for uniq, can come out of an unquoted *.
    if (args.some((w) => w.glob && (/^[-*?[]/.test(w.raw) || prog === 'uniq' || prog === 'xxd'))) return 'uses a wildcard that can turn into an option';
    const plain = args.map((w) => w.text);
    const joined = plain.join(' ');
    // Every regex rule is written for a single line.
    const passes = typeof rule === 'function' ? rule(joined, plain) : !joined.includes('\n') && rule.test(joined);
    if (!passes) return `${prog} ${args[0]?.raw ?? ''} may change state`.replace(/\s+/g, ' ');
  }
  return null;
}
