import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

/** Launch only an owned browser; never discover or attach to an existing port. */
export async function launchOwnedChrome(executable: string, signal?: AbortSignal, persistentProfile?: string) {
  signal?.throwIfAborted();
  let profile = persistentProfile ?? await mkdtemp(join(tmpdir(), 'web-surfer-chrome-'));
  if (persistentProfile) {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    if ((await lstat(profile)).isSymbolicLink()) throw new Error('Managed profile path must not be a symlink');
    profile = await realpath(profile);
    const defaultPath = join(homedir(), 'Library/Application Support/Google/Chrome');
    const personal = await realpath(defaultPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return defaultPath;
      throw error;
    });
    if (profile === personal) throw new Error('Managed profile must not be the personal Chrome directory');
  }
  const lock = `${profile}.lock`;
  if (persistentProfile) {
    try {
      await mkdir(lock, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Managed profile is already owned');
      throw error;
    }
  }
  const child = spawn(executable, [
    `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', 'about:blank',
  ], { detached: Boolean(persistentProfile), stdio: ['ignore', 'ignore', 'pipe'] });
  const ended = new Promise<void>(resolve => child.once('close', () => resolve()));
  let requestClose: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    let graceful = false;
    if (requestClose && child.exitCode === null && child.signalCode === null) {
      try {
        await requestClose();
        graceful = true;
      } catch { /* Fall back to terminating only the owned child. */ }
    }
    if (!graceful && child.exitCode === null && child.signalCode === null) child.kill();
    await ended;
    if (persistentProfile) await rm(lock, { recursive: true, force: true });
    else await rm(profile, { recursive: true, force: true });
  })();
  const lines = createInterface({ input: child.stderr });
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      child.once('error', reject);
      child.on('error', () => undefined);
      lines.once('close', () => {
        signal?.removeEventListener('abort', abort);
        reject(new Error('Owned Chrome closed stderr before DevTools became ready'));
      });
      lines.on('line', line => {
        const match = /^DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)$/.exec(line.trim());
        if (match) {
          signal?.removeEventListener('abort', abort);
          resolve(match[1]);
        }
      });
    });
    if (persistentProfile) {
      await writeFile(join(lock, 'endpoint'), endpoint, { mode: 0o600 });
      await writeFile(join(lock, 'pid'), String(child.pid), { mode: 0o600 });
      await claimController(lock);
    }
    return {
      endpoint,
      pid: child.pid,
      profile,
      close,
      setGracefulClose(next: () => Promise<void>) { requestClose = next; },
      releaseLauncher() {
        lines.close();
        child.stderr?.destroy();
        child.unref();
      },
      exited: () => child.exitCode !== null || child.signalCode !== null,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function claimController(lock: string) {
  const handle = await open(join(lock, 'controller'), 'wx', 0o600);
  await handle.close();
}

export async function releaseController(lock: string) {
  await unlink(join(lock, 'controller'));
}

export async function removeManagedLock(lock: string) {
  await rm(lock, { recursive: true, force: true });
}

export async function writeControlledTab(lock: string, tabId: string) {
  await writeFile(join(lock, 'tab'), tabId, { mode: 0o600 });
}

/** Wait until the recorded owned process has exited. Not a process search. */
export function waitForRecordedExit(pid: number) {
  return new Promise<void>((resolve) => {
    const check = () => {
      try {
        process.kill(pid, 0);
        setImmediate(check);
      } catch {
        resolve();
      }
    };
    check();
  });
}

/** Read only the endpoint recorded for this managed profile. Never scans ports. */
export async function readManagedEndpoint(profile: string) {
  const resolved = await realpath(profile);
  const lock = `${resolved}.lock`;
  const endpoint = (await readFile(join(lock, 'endpoint'), 'utf8')).trim();
  if (!/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+$/.test(endpoint)) throw new Error('Managed endpoint is invalid');
  const pid = Number((await readFile(join(lock, 'pid'), 'utf8')).trim());
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('Managed browser pid is invalid');
  let tab: string | undefined;
  try {
    tab = (await readFile(join(lock, 'tab'), 'utf8')).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { endpoint, lock, pid, tab };
}

/** Serialize first use and reuse the same owned CDP endpoint until shutdown. */
export function managedChrome(executable: string, profile?: string) {
  let owned: ReturnType<typeof launchOwnedChrome> | undefined;
  return {
    async get(signal?: AbortSignal) {
      signal?.throwIfAborted();
      const attempt = owned ??= launchOwnedChrome(executable, signal, profile);
      try {
        const chrome = await attempt;
        if (chrome.exited()) throw new Error('Owned Chrome exited; close it before starting another');
        return chrome;
      } catch (error) {
        if (owned === attempt) {
          owned = undefined;
          await attempt.then(chrome => chrome.close(), () => undefined);
        }
        throw error;
      }
    },
    async close() {
      const attempt = owned;
      if (attempt) await attempt.then(chrome => chrome.close(), () => undefined);
      if (owned === attempt) owned = undefined;
    },
    async releaseLauncher() {
      const attempt = owned;
      if (attempt) await attempt.then(chrome => chrome.releaseLauncher(), () => undefined);
    },
  };
}
