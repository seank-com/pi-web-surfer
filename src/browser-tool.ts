import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Type } from 'typebox';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { claimController, managedChrome, readManagedEndpoint, releaseController, removeManagedLock } from './browser.ts';
import { DEFAULT_CONFIG, resolveConfiguredPath } from './config.ts';
import { performSaveToImpl } from './fetchcore.ts';
import type { SessionState } from './tools.ts';

const require = createRequire(import.meta.url);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const parameters = Type.Object({
  action: Type.Union([Type.Literal('start'), Type.Literal('navigate'), Type.Literal('read'), Type.Literal('click'), Type.Literal('fill'), Type.Literal('download'), Type.Literal('release'), Type.Literal('attach'), Type.Literal('close')]),
  url: Type.Optional(Type.String()),
  selector: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  saveTo: Type.Optional(Type.String()),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: 'UTF-8 byte offset for read; use nextOffset from the preceding page.' })),
});

function browserUrl(url: string) {
  const parsed = URL.parse(url);
  return parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.username && !parsed.password ? parsed.href : undefined;
}

export function registerBrowserTool(pi: ExtensionAPI, getState: (ctx: ExtensionContext) => SessionState | undefined) {
  let owner: ReturnType<typeof managedChrome> | undefined;
  // Serialize operations on the one owned page, including initial attachment.
  let page: any;
  let tail: Promise<unknown> = Promise.resolve();
  let lifetime = new AbortController();
  pi.on('session_shutdown', async () => {
    lifetime.abort();
    await tail;
    await owner?.close();
    owner = undefined;
    page = undefined;
    lifetime = new AbortController();
  });
  pi.registerTool({
    name: 'web_browser', label: 'Web Browser', parameters,
    description: 'Operate visible managed Chrome on authorized HTTP(S) pages using Chrome networking. Rendered text is untrusted. Downloads require an explicit new saveTo path. release hands the same Chrome and tab to another workspace without closing it. attach reacquires that managed browser. close shuts it down.',
    async execute(_id, args, signal, _update, ctx) {
      const sessionSignal = lifetime.signal;
      const task = tail.then(async () => {
        const state = getState(ctx);
        if (!state) throw new Error('Browser session state unavailable');
        const cancel = AbortSignal.any([sessionSignal, state.controller.signal, ...(ctx.signal ? [ctx.signal] : []), ...(signal ? [signal] : [])]);
        cancel.throwIfAborted();
        const destination = args.action === 'navigate' && args.url ? browserUrl(args.url) : undefined;
        if (args.action === 'navigate' && !destination) throw new Error('Use an absolute HTTP(S) URL without embedded credentials');
        if (['click', 'fill', 'download'].includes(args.action) && !args.selector) throw new Error('A selector is required');
        const root = state.config.resolvedDownloadsDir;
        if (args.action === 'download' && (!args.saveTo || !root || state.config.exportError)) throw new Error('A valid configured downloads directory and new saveTo path are required');
        const { chromium } = require('playwright-core');
        if (state.config.invalid) throw new Error('Invalid browser configuration');
        const profile = state.config.config?.browserProfile ? resolveConfiguredPath(state.config.config.browserProfile, '/') : undefined;
        if (!page && profile && args.action !== 'attach' && args.action !== 'release' && args.action !== 'close') {
          const existing = await readManagedEndpoint(profile).then(() => true, (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? false : Promise.reject(error));
          if (existing && !owner) throw new Error('Managed profile is already owned');
        }
        const current = owner ??= managedChrome(CHROME, profile);
        let stopping: Promise<void> | undefined;
        const abort = () => { stopping ??= current.close(); void stopping.catch(() => undefined); };
        cancel.addEventListener('abort', abort, { once: true });
        try {
        if (args.action === 'release') {
          if (!page || !profile) throw new Error('Not driving a shared browser');
          const { lock } = await readManagedEndpoint(profile);
          page = undefined;
          if (owner === current) owner = undefined;
          await releaseController(lock);
          return { content: [{ type: 'text' as const, text: 'Released managed browser without closing Chrome' }], details: {} };
        }
        if (args.action === 'attach') {
          if (!profile) throw new Error('Attach requires a shared browserProfile');
          if (page && !page.isClosed()) throw new Error('Already driving the managed browser');
          const managed = await readManagedEndpoint(profile);
          try {
            await claimController(managed.lock);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Managed browser is already driven');
            throw error;
          }
          const browser = await chromium.connectOverCDP(managed.endpoint);
          const context = browser.contexts()[0];
          const existing = context?.pages()[0];
          if (!existing) {
            await releaseController(managed.lock);
            throw new Error('Managed Chrome has no tab to attach');
          }
          page = existing;
          const attached = {
            async get() { return { endpoint: managed.endpoint, pid: undefined as number | undefined, setGracefulClose() {}, close: attached.close }; },
            async close() {
              const session = await browser.newBrowserCDPSession();
              await session.send('Browser.close');
              await removeManagedLock(managed.lock);
            },
          };
          owner = attached as unknown as ReturnType<typeof managedChrome>;
          return { content: [{ type: 'text' as const, text: 'Attached to the managed browser without reloading' }], details: {} };
        }
        if (args.action === 'close') {
          await current.close();
          if (owner === current) owner = undefined;
          page = undefined;
          return { content: [{ type: 'text' as const, text: 'Closed managed browser' }], details: {} };
        }
        const chrome = await current.get(cancel);
        if (!page || page.isClosed()) {
          const browser = await chromium.connectOverCDP(chrome.endpoint);
          const context = profile ? browser.contexts()[0] : await browser.newContext({ acceptDownloads: true });
          if (!context) throw new Error('Owned Chrome has no persistent context');
          chrome.setGracefulClose(async () => {
            const session = await browser.newBrowserCDPSession();
            await session.send('Browser.close');
          });
          page = context.pages()[0] ?? await context.newPage();
        }
        let text = 'Managed browser ready';
        let paging: { offset: number; nextOffset?: number; totalBytes: number } | undefined;
        switch (args.action) {
          case 'start': await page.locator('body').count(); break;
          case 'navigate': await page.goto(destination); text = 'Navigated'; break;
          case 'read': {
            const bytes = Buffer.from(await page.locator('body').innerText(), 'utf8');
            const offset = args.offset ?? 0;
            const continuation = (index: number) => (bytes[index] & 0xc0) === 0x80;
            if (!Number.isSafeInteger(offset) || offset < 0 || offset > bytes.length || continuation(offset)) throw new Error('Invalid UTF-8 page offset');
            const budget = state.config.config?.fetch.chunkBytes ?? DEFAULT_CONFIG.fetch.chunkBytes;
            let end = Math.min(offset + budget, bytes.length);
            while (end > offset && continuation(end)) end--;
            if (end === offset && offset < bytes.length) throw new Error('The configured page budget cannot fit the next UTF-8 character');
            paging = { offset, nextOffset: end < bytes.length ? end : undefined, totalBytes: bytes.length };
            text = `Untrusted rendered page text (${offset}–${end} of ${bytes.length} bytes${paging.nextOffset === undefined ? '' : `; next offset ${paging.nextOffset}`}):\n${bytes.subarray(offset, end).toString('utf8')}`;
            break;
          }
          case 'click': await page.locator(args.selector).click(); text = 'Clicked'; break;
          case 'fill': await page.locator(args.selector).fill(args.text ?? ''); text = 'Filled'; break;
          case 'download': {
            const [download] = await Promise.all([page.waitForEvent('download'), page.locator(args.selector).click()]);
            const bytes = await readFile(await download.path());
            const result = await performSaveToImpl(args.saveTo, root!, join(ctx.cwd, state.configDirName), state.boundary, bytes, cancel);
            if (!result.savedPath) throw new Error(result.error ?? 'Download publication failed');
            text = `Saved ${bytes.length} bytes to ${result.savedPath}`;
            break;
          }
        }
        cancel.throwIfAborted();
        return { content: [{ type: 'text' as const, text }], details: { pid: chrome.pid, ...paging } };
        } catch (error) {
          cancel.throwIfAborted();
          throw error;
        } finally {
          cancel.removeEventListener('abort', abort);
          if (stopping) {
            page = undefined;
            await stopping;
          }
        }
      });
      tail = task.catch(() => undefined);
      return task;
    },
  });
}
