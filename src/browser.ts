import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

/** Launch only an owned browser; never discover or attach to an existing port. */
export async function launchOwnedChrome(executable: string, signal?: AbortSignal, persistentProfile?: string) {
  signal?.throwIfAborted();
  const profile = persistentProfile ?? await mkdtemp(join(tmpdir(), 'web-surfer-chrome-'));
  const lock = `${profile}.lock`;
  if (persistentProfile) {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    if (await realpath(profile) !== profile) throw new Error('Managed profile path must not traverse a symlink');
    await mkdir(lock, { mode: 0o700 });
  }
  const child = spawn(executable, [
    `--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const ended = new Promise<void>(resolve => child.once('close', () => resolve()));
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    child.kill();
    await ended;
    if (persistentProfile) await rmdir(lock);
    else await rm(profile, { recursive: true, force: true });
  })();
  const lines = createInterface({ input: child.stderr });
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      const abort = () => reject(signal?.reason);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      child.once('error', reject);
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
    return { endpoint, pid: child.pid, close, exited: () => child.exitCode !== null || child.signalCode !== null };
  } catch (error) {
    await close();
    throw error;
  }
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
  };
}
