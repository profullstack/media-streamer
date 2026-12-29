import { describe, it, expect, vi, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildProvisionScript,
  generateSeedboxToken,
  parseSteps,
  provisionTorlink,
  DEFAULT_FILES_PORT,
  DEFAULT_SERVE_PORT,
} from './provision';
import { execRemote } from './ssh-transport';

vi.mock('./ssh-transport', () => ({ execRemote: vi.fn() }));

/**
 * Run a script that calls the installer's real stop_torlink, in a sandbox.
 *
 * stop_torlink disables and DELETES the torlink systemd units, asks pm2 and sudo
 * to do the same, and kills every process on the machine whose command line
 * matches "torlink". Run bare, this test did exactly that to whatever box ran
 * the suite: on our own app host every commit (the pre-commit hook runs the
 * suite) removed the live seedbox's units and killed any process with "torlink"
 * in its path, other vitest workers included (found 2026-12-29).
 *
 * So: its own session, a throwaway HOME, no-op systemctl/sudo/pm2/loginctl, and
 * a pgrep that only ever sees processes of this session.
 */
function runSandboxed(command: string[], input?: string): { stdout: string; stderr: string; status: number | null } {
  const dir = mkdtempSync(join(tmpdir(), 'bt-sandbox-'));
  try {
    const bin = join(dir, 'bin');
    const home = join(dir, 'home');
    mkdirSync(bin);
    mkdirSync(home);
    const realPgrep = spawnSync('bash', ['-c', 'command -v pgrep'], { encoding: 'utf8' }).stdout.trim();
    const stub = (name: string, body: string): void => {
      writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    for (const name of ['systemctl', 'pm2', 'loginctl', 'crontab']) stub(name, 'exit 0');
    stub('sudo', 'exit 1');
    // Only this session: the session id is this process's own (setsid below).
    stub('pgrep', `exec "${realPgrep}" -s "$(ps -o sid= -p $$ | tr -d ' ')" "$@"`);
    const r = spawnSync('setsid', ['-w', ...command], {
      input,
      encoding: 'utf8',
      timeout: 30_000,
      // Nothing of the caller's environment but PATH: no XDG_RUNTIME_DIR, no real HOME.
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, HOME: home, USER: 'sandbox' } as unknown as NodeJS.ProcessEnv,
    });
    return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('seedbox provisioner', () => {
  describe('generateSeedboxToken', () => {
    it('produces a URL-safe token with no padding', () => {
      const tok = generateSeedboxToken();
      expect(tok).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(tok.length).toBeGreaterThanOrEqual(24);
      expect(generateSeedboxToken()).not.toBe(tok);
    });
  });

  describe('buildProvisionScript', () => {
    const script = buildProvisionScript('TOK123_-', DEFAULT_SERVE_PORT, DEFAULT_FILES_PORT);

    /**
     * 2026-12-02: `c0mpute plugin install torlink` never finished. stop_torlink's
     * bare `pkill -f 'torli?nk'` matched the word "torlink" in the installer's own
     * parent (`c0mpute plugin install torlink`), killed it mid-install, and the
     * plugin was never recorded. It must kill stray torlink daemons, never its own
     * process chain.
     */
    it('stop_torlink kills stray torlink daemons but not its own parent chain', () => {
      const fn = /stop_torlink\(\)\{[\s\S]*?\n\}/.exec(script)?.[0];
      expect(fn).toBeTruthy();
      const body = [
        '(exec -a "node /x/torlnk/dist/cli.js serve" sleep 60) &',
        'STRAY=$!',
        'sleep 0.3',
        fn!,
        'stop_torlink',
        'sleep 0.3',
        'if kill -0 "$STRAY" 2>/dev/null; then echo STRAY_ALIVE; kill "$STRAY"; else echo STRAY_DEAD; fi',
        'echo PARENT_SURVIVED',
      ].join('\n');
      // The parent's own command line carries "torlink", like `c0mpute plugin install torlink`.
      const r = runSandboxed(['bash', '-c', 'exec -a "c0mpute plugin install torlink" bash -s'], body);
      expect(r.stdout).toContain('STRAY_DEAD');
      expect(r.stdout).toContain('PARENT_SURVIVED');
      // As long as the shell above gets: walking a busy box's processes takes a while.
    }, 35_000);

    /**
     * 2026-12-28: the installer saved as ~/.torlink-install.sh died at this step
     * on four boxes. The wrapper pipes the body's output into a `while read`
     * loop, and that loop is the saved script forked: its command line carries
     * the file name, and it is a sibling of the body, not an ancestor.
     */
    it('stop_torlink spares the pipeline stage reading its own output', () => {
      const fn = /stop_torlink\(\)\{[\s\S]*?\n\}/.exec(script)?.[0];
      expect(fn).toBeTruthy();
      const dir = mkdtempSync(join(tmpdir(), 'bt-inst-'));
      try {
        const body = join(dir, 'body.sh');
        const wrapper = join(dir, 'torlink-install.sh');
        writeFileSync(
          body,
          [
            '(exec -a "node /x/torlnk/dist/cli.js serve" sleep 60) &',
            'STRAY=$!',
            'sleep 0.3',
            fn!,
            'stop_torlink',
            'sleep 0.3',
            'if kill -0 "$STRAY" 2>/dev/null; then echo STRAY_ALIVE; kill "$STRAY"; else echo STRAY_DEAD; fi',
            'echo BODY_DONE',
          ].join('\n')
        );
        writeFileSync(
          wrapper,
          `bash "${body}" 2>&1 | while IFS= read -r line; do echo "LINE:$line"; done\necho WRAPPER_DONE\n`
        );
        const r = runSandboxed(['bash', wrapper]);
        // The reader lived to print the body's last line, and the stray still died.
        expect(r.stdout).toContain('LINE:BODY_DONE');
        expect(r.stdout).toContain('LINE:STRAY_DEAD');
        expect(r.stdout).toContain('WRAPPER_DONE');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 35_000);

    it('installs the torlink fork (with the concurrency cap) and enforces Node >= 22', () => {
      // @latest so a cached global actually upgrades.
      expect(script).toContain('npm i -g "$@" "$PKG@latest"');
      expect(script).toContain("PKG='@profullstack/torlink'");
      expect(script).toContain('TORLINK_MAX_DOWNLOADS=2');
      expect(script).toContain('-lt 22');
    });

    /**
     * Every route the install can take, because each exists for a box that
     * actually failed without it:
     *   - a root-owned global prefix with no passwordless sudo -> per-user prefix
     *   - npm 11, where a dependency's `npx only-allow pnpm` preinstall dies with
     *     ENOENT and fails the whole install -> --ignore-scripts
     *   - a user-managed Node that root cannot see -> sudo with absolute paths
     */
    it('has an unprivileged and a scripts-free way to install', () => {
      expect(script).toContain('_npm_g --ignore-scripts');
      expect(script).toContain('_npm_g --prefix "$LOCAL_PREFIX"');
      expect(script).toContain('_npm_g --prefix "$LOCAL_PREFIX" --ignore-scripts');
      // Root last, and reaching node/npm by absolute path.
      expect(script).toContain('sudo -n "$NODE_BIN" "$NPM_BIN" i -g');
      // Suppressing scripts must not silently skip torlink's OWN postinstall.
      expect(script).toContain('node scripts/ensure-webrtc.cjs');
    });

    /**
     * npm's last three lines are always "A complete log of this run can be found
     * in:", so the old `tail -n 3` reported nothing about the actual failure --
     * which is why a broken install could not be diagnosed from the UI at all.
     */
    it('reports what npm actually complained about', () => {
      expect(script).toContain('npm_err()');
      expect(script).toContain('emit install fail "$(npm_err /tmp/torlnk-install.log)"');
      expect(script).not.toContain('emit install fail "$(tail -n 3 /tmp/torlnk-install.log');
    });

    it('resolves the daemon from the global bin, not PATH (a ~/.local/bin shadow must not win)', () => {
      // The "older torlink without torrent controls" bug: a stale ~/.local/bin/torlnk
      // wrapper shadowed the freshly-installed global build. Resolve via npm prefix,
      // and repoint the shadow wrapper.
      // Conditional now: a user-prefix install sets GLOBAL_BIN itself, and the
      // global prefix is only consulted when it did not.
      expect(script).toContain('[ -n "$GLOBAL_BIN" ] || GLOBAL_BIN="$(npm prefix -g 2>/dev/null)/bin/torlnk"');
      expect(script).toContain('.local/bin/torlnk');
      expect(script).not.toContain('BIN=$(command -v torlnk 2>/dev/null || true)');
    });

    it('verifies /control is actually served (catches a stale build that only has /add,/status)', () => {
      expect(script).toContain('/control');
      expect(script).toContain('no such torrent'); // present route
      expect(script).toContain('not found'); // missing route -> emit controls fail
    });

    it('starts serve and files daemons bound to the public host', () => {
      expect(script).toContain(`serve --host 0.0.0.0 --port "$SERVE_PORT"`);
      expect(script).toContain(`files --host 0.0.0.0 --port "$FILES_PORT"`);
      expect(script).toContain('--daemon');
      expect(script).toContain("TOK='TOK123_-'");
      expect(script).toContain("SERVE_PORT='9161'");
      expect(script).toContain("FILES_PORT='9160'");
    });

    it('never puts the bearer token on a command line', () => {
      // argv is world-readable via `ps`, so `--token <secret>` hands the seedbox
      // API key to every user on the box. torlink reads
      // `U.token ?? process.env.TORLINK_API_TOKEN` and refuses to bind a public
      // interface with no token at all, so the env-var route is both safe and
      // fail-loud.
      // Compare executable lines only — a comment mentioning the flag is fine.
      const code = script
        .split('\n')
        .filter((line) => !line.trim().startsWith('#'))
        .join('\n');
      expect(code).not.toContain('--token');
      expect(code).toContain('TORLINK_API_TOKEN=');
      expect(code).toContain('TORLINK_FILES_TOKEN=');
    });

    // Pull out just the `serve ... --daemon` invocation so assertions target the
    // real command, not the surrounding explanatory comments.
    const serveCmd = (s: string): string => (s.match(/serve --host[^\n]*--daemon/)?.[0] ?? '');

    it('time-limits seeding via torlink --seed-time (default 2h) and keeps files', () => {
      // Defaults to 2h; the serve daemon never passes --delete-files.
      expect(serveCmd(script)).toContain('--seed-time 2h');
      expect(serveCmd(script)).not.toContain('--delete-files');
      // The old delete-after-6h cron (find -mmin +N -delete every 30m) is gone.
      expect(script).not.toContain('-mmin');
      expect(script).not.toContain('*/30 * * * *');
      // …but re-provisioning still strips that cron off boxes that already have it.
      expect(script).toContain('torlink-autopurge-media-streamer');
    });

    it('installs a cron that self-updates torlink via `torlnk update`', () => {
      expect(script).toContain('torlink-autoupdate-media-streamer');
      expect(script).toContain('update >>'); // `"$BIN" update >> ...log`
      expect(script).toContain('NODE_BIN_DIR='); // pins PATH for cron
    });

    it('runs the updater hourly, not every 5 min (each run restarts the daemons)', () => {
      // */5 meant 288 restart windows a day; the app sees ECONNREFUSED in each
      // one. Liveness is the watchdog's job, not the updater's.
      const updLine = script.match(/^UPD_LINE=.*$/m)?.[0] ?? '';
      expect(updLine).toContain('17 * * * *');
      expect(updLine).not.toContain('*/5 * * * *');
    });

    it('pins cron PATH to the real global bin dir, not dirname of a cli.cjs path', () => {
      expect(script).toContain('GLOBAL_BIN_DIR="$(npm prefix -g 2>/dev/null)/bin"');
      expect(script).not.toContain('GLOBAL_BIN_DIR=$(dirname "$BIN")');
    });

    it('supervises the daemons with systemd --user (Restart=always + linger)', () => {
      expect(script).toContain('torlink-serve.service');
      expect(script).toContain('torlink-files.service');
      expect(script).toContain('Restart=always');
      expect(script).toContain('enable-linger');
      expect(script).toContain('systemctl --user enable --now');
      // The unsupervised path must remain as a fallback.
      expect(script).toContain('SUPERVISED=0');
      expect(script).toContain('if [ "$SUPERVISED" = "1" ]; then');
    });

    it('installs a watchdog that restarts torlink when /health stops answering', () => {
      expect(script).toContain('torlink-watchdog-media-streamer');
      expect(script).toContain('.torlnk-watchdog.sh');
      const wdLine = script.match(/^WD_LINE=.*$/m)?.[0] ?? '';
      expect(wdLine).toContain('*/5 * * * *'); // liveness probe every 5 min
      // Restarts via systemd when present, else relaunches the daemons directly.
      expect(script).toContain('systemctl --user restart torlink-serve.service');
      // The timestamp must be evaluated when the watchdog RUNS, not when the
      // heredoc that writes it is expanded.
      expect(script).toContain('\\$(date -Is)');
    });

    it('tears down supervisors before killing strays so Restart=always cannot resurrect a daemon', () => {
      const stopFn = script.match(/stop_torlink\(\)\{[\s\S]*?\n\}/)?.[0] ?? '';
      expect(stopFn).toBeTruthy();
      // Compare actual commands — comments mention both names, so matching the
      // raw text would assert nothing about execution order.
      const commands = stopFn
        .split('\n')
        .filter((line) => !line.trim().startsWith('#'))
        .join('\n');
      // The stray kill is a pgrep loop (never the installer's own process chain).
      expect(commands).toContain("pgrep -f 'torli?nk'");
      expect(commands.indexOf('systemctl')).toBeLessThan(commands.indexOf("pgrep -f 'torli?nk'"));
    });

    it('honors a custom seeding window and supports 0 = seed indefinitely', () => {
      expect(
        serveCmd(buildProvisionScript('T', DEFAULT_SERVE_PORT, DEFAULT_FILES_PORT, undefined, 6))
      ).toContain('--seed-time 6h');
      const forever = buildProvisionScript('T', DEFAULT_SERVE_PORT, DEFAULT_FILES_PORT, undefined, 0);
      expect(serveCmd(forever)).not.toContain('--seed-time');
      expect(forever).toContain('seeds indefinitely');
    });

    it('opens firewall ports via ufw or firewalld', () => {
      expect(script).toContain('ufw allow "$SERVE_PORT"/tcp');
      expect(script).toContain('firewall-cmd');
    });

    it('health-checks the add-API', () => {
      expect(script).toContain('/health');
    });

    it('pins uint8-util, whose 2.3.x release crashes the daemon on every magnet', () => {
      // uint8-util 2.3.x broke arr2hex. It arrives transitively through
      // webtorrent on a caret range, so `npm i -g` re-fetches it on every
      // install — torlink then 200s the add and dies mid-metadata, taking the
      // in-memory queue with it. Upstream pins 2.2.6; so do we, until the fork
      // ships a release carrying that pin.
      expect(script).toContain('UINT8_PIN=2.2.6');
      expect(script).toContain('uint8-util@$UINT8_PIN');
      expect(script).toContain('emit uint8 ok');
      expect(script).toContain('emit uint8 fail');
    });

    it('pins uint8-util only after the package root is known', () => {
      // The script runs under `set -u`; referencing $PKG_ROOT before it is
      // assigned would abort the whole provision.
      expect(script.indexOf('PKG_ROOT=')).toBeLessThan(script.indexOf('UINT8_PIN='));
      // And after the install, or there would be nothing to pin into.
      expect(script.indexOf('npm i -g "$PKG@latest"')).toBeLessThan(script.indexOf('UINT8_PIN='));
    });

    it('re-pinning is a no-op when the good version is already there', () => {
      expect(script).toContain('emit uint8 skip');
      expect(script).toContain('"$UINT8_HAVE" = "$UINT8_PIN"');
    });
  });

  describe('parseSteps', () => {
    it('parses STEP and RESULT lines', () => {
      const out = [
        'STEP|node|ok|v22.5.0',
        'STEP|install|ok|npm i -g torlnk',
        'STEP|serve|ok|add-API listening on 9161',
        'STEP|files|ok|file server listening on 9160',
        'STEP|ports|skip|no ufw/firewalld',
        'STEP|health|ok|{"ok":true}',
        'RESULT|ok',
      ].join('\n');
      const { steps, result } = parseSteps(out);
      expect(result).toBe('ok');
      expect(steps).toHaveLength(6);
      expect(steps[0]).toEqual({ name: 'node', status: 'ok', detail: 'v22.5.0' });
      expect(steps[4]).toEqual({ name: 'ports', status: 'skip', detail: 'no ufw/firewalld' });
    });

    it('preserves detail text containing pipes and marks a failed result', () => {
      const { steps, result } = parseSteps('STEP|install|fail|error: a|b|c\nRESULT|fail');
      expect(result).toBe('fail');
      expect(steps[0]).toEqual({ name: 'install', status: 'fail', detail: 'error: a|b|c' });
    });

    it('returns null result when no RESULT line is present', () => {
      const { result } = parseSteps('STEP|node|ok|v22');
      expect(result).toBeNull();
    });
  });
});

describe('seedbox provisioner — install must leave a daemon that stays up', () => {
  const script = buildProvisionScript('TOK123_-', DEFAULT_SERVE_PORT, DEFAULT_FILES_PORT);

  it('disables systemd’s start rate limit so a crash loop never lands in failed', () => {
    // Default is 5 starts / 10s, after which systemd gives up permanently —
    // recreating the exact dead-daemon state these units exist to prevent.
    expect(script).toContain('StartLimitIntervalSec=0');
    // Once per unit ([Unit] section of serve and files).
    expect(script.match(/StartLimitIntervalSec=0/g)).toHaveLength(2);
  });

  it('clears failed state before the watchdog restarts (restart refuses otherwise)', () => {
    const wd = script.match(/cat > "\$WD" <<WDEOF[\s\S]*?WDEOF/)?.[0] ?? '';
    expect(wd).toContain('reset-failed');
    expect(wd.indexOf('reset-failed')).toBeLessThan(wd.indexOf('systemctl --user restart'));
  });

  it('re-probes after a delay so a daemon that dies immediately is not reported ok', () => {
    expect(script).toContain('emit stable ok');
    expect(script).toContain('emit stable fail');
    // The re-probe must come after a wait, not back-to-back with the first check.
    const stable = script.indexOf('--- does it STAY up? ---');
    expect(stable).toBeGreaterThan(-1);
    expect(script.slice(stable, stable + 400)).toMatch(/sleep \d+/);
  });

  it('reports why a dead daemon died instead of a bare "did not answer"', () => {
    expect(script).toContain('why_dead()');
    expect(script).toContain('journalctl --user -u torlink-serve.service');
    expect(script).toContain('$(why_dead)');
  });

  it('imports magnets stranded in the legacy watch folder', () => {
    expect(script).toContain('LEGACY_WATCH="$HOME/Downloads/watch"');
    expect(script).toContain('emit rescue ok');
    expect(script).toContain('.processed');
    // Body built via node, so a magnet with quotes cannot break the JSON.
    expect(script).toContain('JSON.stringify({magnet:m})');
  });

  it('still does not create a watch dir (nothing reads it)', () => {
    expect(script).not.toContain('mkdir -p "$WATCH"');
    expect(script).not.toContain('WATCH="$HOME/Downloads/watch"\nmkdir');
  });
});

describe('watchdog — must be able to reach systemd from cron', () => {
  const script = buildProvisionScript('TOK123_-', DEFAULT_SERVE_PORT, DEFAULT_FILES_PORT);
  const wd = script.match(/cat > "\$WD" <<WDEOF[\s\S]*?\nWDEOF/)?.[0] ?? '';

  it('extracts the watchdog body', () => {
    expect(wd).toBeTruthy();
  });

  // Comments in this block mention systemctl by name, so order must be asserted
  // against real commands only — matching raw text would prove nothing.
  const wdCommands = wd
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  it('sets XDG_RUNTIME_DIR/DBUS before calling systemctl --user', () => {
    // cron has no login session: without these, `systemctl --user` fails with
    // "Failed to connect to user scope bus" on every run, so the watchdog never
    // actually restarted the units it exists to restart.
    expect(wdCommands).toContain('XDG_RUNTIME_DIR');
    expect(wdCommands).toContain('DBUS_SESSION_BUS_ADDRESS');
    expect(wdCommands.indexOf('XDG_RUNTIME_DIR')).toBeLessThan(wdCommands.indexOf('systemctl --user'));
    expect(wdCommands.indexOf('DBUS_SESSION_BUS_ADDRESS')).toBeLessThan(
      wdCommands.indexOf('systemctl --user')
    );
  });

  it('resolves the uid when the watchdog runs, not when it is written', () => {
    // A bare $(id -u) inside the unquoted heredoc would bake the PROVISIONING
    // shell's uid into the file.
    expect(wd).toContain('/run/user/\\$(id -u)');
    expect(wd).not.toMatch(/XDG_RUNTIME_DIR="\/run\/user\/\d+"/);
  });

  it('re-probes health before falling back to an unsupervised daemon', () => {
    // Spawning a bare daemon while the unit is mid-restart races it for the
    // port; the loser then crash-loops forever against a port it cannot bind.
    const restart = wd.indexOf('systemctl --user restart');
    const fallback = wd.indexOf('--daemon');
    expect(restart).toBeGreaterThan(-1);
    expect(fallback).toBeGreaterThan(restart);
    const between = wd.slice(restart, fallback);
    expect(between).toMatch(/curl[^\n]*\/health/);
    expect(between).toMatch(/sleep \d+/);
    // The old `restart ... && exit 0` short-circuit treated a queued restart as
    // proof the port was bound.
    expect(wd).not.toContain('restart torlink-serve.service torlink-files.service >/dev/null 2>&1 && exit 0');
  });

  it('retries the stability probe so one dropped packet cannot fail a healthy box', () => {
    const stable = script.slice(script.indexOf('--- does it STAY up? ---'));
    expect(stable).toContain('STABLE=0');
    expect(stable).toMatch(/for _ in 1 2 3/);
  });
});

describe('provisionTorlink — a daemon we watched die is not a successful install', () => {
  const ssh = {
    host: 'seedbox.example.com',
    port: 22,
    user: 'ubuntu',
    privateKey: 'KEY',
    privateKeyPath: null,
    watchDir: null,
    addCommand: 'true',
  };

  const runWith = async (lines: string[]) => {
    vi.mocked(execRemote).mockResolvedValue({ stdout: lines.join('\n'), stderr: '' } as never);
    return provisionTorlink(ssh, { token: 'TOK' });
  };

  beforeEach(() => vi.mocked(execRemote).mockReset());

  it('fails the install when the daemon died inside the stability window', async () => {
    const result = await runWith([
      'STEP|install|ok|npm i -g @profullstack/torlink@latest',
      'STEP|serve|ok|add-API on 9161',
      'STEP|health|ok|{"ok":true}',
      'STEP|stable|fail|torlink started but died within ~15s — Main process exited',
      'RESULT|ok',
    ]);
    expect(result.ok).toBe(false);
    // No token ⇒ the route 502s instead of wiring a dead box into the config.
    expect(result.token).toBeNull();
    expect(result.steps.find((s) => s.name === 'stable')?.status).toBe('fail');
  });

  it('succeeds when the daemon is still serving after the window', async () => {
    const result = await runWith([
      'STEP|serve|ok|add-API on 9161',
      'STEP|stable|ok|still serving 15s after start',
      'RESULT|ok',
    ]);
    expect(result.ok).toBe(true);
    expect(result.token).toBe('TOK');
  });

  it('does not require a stable step that an older script never emitted', async () => {
    const result = await runWith(['STEP|serve|ok|add-API on 9161', 'RESULT|ok']);
    expect(result.ok).toBe(true);
  });
});

describe('seedbox provisioner — bittorrent-tracker peer ip fix (2026-12-02)', () => {
  const script = buildProvisionScript('T', DEFAULT_SERVE_PORT, DEFAULT_FILES_PORT);

  it('installs the tracker fix helper with a quoted heredoc and runs it', () => {
    expect(script).toContain(`cat >> "$TRACKER_FIX" <<'TRACKERFIX'`);
    expect(script).toContain('peer-ip-bytes-fix');
    expect(script).toContain('p.ip = Buffer.from(p.ip).toString()');
    // the shell line continuations survived the TS template literal
    expect(script).toContain('> "$f.fix.js" \\\n  && node --check "$f.fix.js"');
    expect(script).toMatch(/TRACKER_OUT=\$\("\$TRACKER_FIX" 2>&1\)/);
  });

  it('re-applies the fix after every hourly torlnk update', () => {
    const upd = script.split('\n').find((l) => l.startsWith('UPD_LINE='));
    expect(upd).toBeDefined();
    expect(upd).toMatch(/update >> \\"\$HOME\/\.torlnk-update\.log\\" 2>&1; \\"\$TRACKER_FIX\\"/);
  });

  it('has no backtick command substitution inside unquoted heredocs (they ran ps/systemctl at install time)', () => {
    const hits: string[] = [];
    let tag: string | null = null;
    for (const l of script.split('\n')) {
      if (tag) {
        if (l === tag) tag = null;
        else if (l.includes('`')) hits.push(l);
        continue;
      }
      const m = /<<([A-Z_]+)$/.exec(l);
      if (m) tag = m[1];
    }
    expect(hits).toEqual([]);
  });
});

describe('watchdog — systemd keeps the port, never a bare daemon', () => {
  const script = buildProvisionScript('TOK123_-', DEFAULT_SERVE_PORT, DEFAULT_FILES_PORT);
  const wd = script.match(/cat > "\$WD" <<WDEOF[\s\S]*?\nWDEOF/)?.[0] ?? '';
  const wdCommands = wd
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  it('hands the port back to systemd when a bare daemon is squatting on it', () => {
    // seed.vienna, 2026-12-28: a fallback daemon answered /health for eight days
    // while the unit crash-looped 104,561 times on EADDRINUSE. The squatter
    // check has to run BEFORE the health short-circuit, or it never runs at all.
    const check = wdCommands.indexOf('squatter "$SERVE_PORT" torlink-serve.service');
    const healthExit = wdCommands.indexOf('/health" >/dev/null 2>&1 && exit 0');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(healthExit);
    expect(wdCommands).toContain('squatter "$FILES_PORT" torlink-files.service');
    // It compares the port holder with the unit's own MainPID and only ever
    // stops a torlnk, evaluated when the watchdog runs.
    expect(wd).toContain('systemctl --user show -p MainPID --value "\\$2"');
    expect(wd).toContain("grep -q 'torlnk' || return 0");
    expect(wd).toContain('kill "\\$holder"');
  });

  it('never starts a bare daemon on a box systemd manages', () => {
    const guard = wdCommands.indexOf('[ "\\$SUPERVISED" = 1 ] && exit 0');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(wdCommands.indexOf('--daemon'));
  });

  it('writes a watchdog that bash can parse and that carries no backticks', () => {
    // Backticks in this unquoted heredoc run as commands at install time; that
    // once pasted a full unit listing into the watchdog on a live box.
    expect(wd).not.toContain('`');
    const body = wd.replace(/^cat > "\$WD" <<WDEOF\n/, '').replace(/\nWDEOF$/, '');
    // What the installing shell writes to disk: \$ becomes $, plain $VARS expand.
    const written = body
      .replace(/\$(SERVE_PORT|FILES_PORT|HOME|TOK|BIN|DATA|UNIT_PATH)\b/g, 'x')
      .replace(/\\\$/g, '$');
    const r = spawnSync('bash', ['-n'], { input: written, encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
  });
});
