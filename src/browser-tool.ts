import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Type } from 'typebox';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { managedChrome } from './browser.ts';
import { performSaveToImpl } from './fetchcore.ts';
import type { SessionState } from './tools.ts';

const require = createRequire(import.meta.url);
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const parameters = Type.Object({
  action: Type.Union([Type.Literal('start'), Type.Literal('navigate'), Type.Literal('read'), Type.Literal('click'), Type.Literal('fill'), Type.Literal('download')]),
  url: Type.Optional(Type.String()),
  selector: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  saveTo: Type.Optional(Type.String()),
});

function loopback(url: string) {
  const parsed = new URL(url);
  return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1' && !parsed.username && !parsed.password;
}

export function registerBrowserTool(pi: ExtensionAPI, getState: (ctx: ExtensionContext) => SessionState | undefined) {
  const owner = managedChrome(CHROME);
  // Serialize operations on the one owned page, including initial attachment.
  let page: any;
  let tail: Promise<unknown> = Promise.resolve();
  pi.on('session_shutdown', async () => {
    await owner.close();
    page = undefined;
  });
  pi.registerTool({
    name: 'web_browser', label: 'Web Browser', parameters,
    description: 'Operate visible managed Chrome on a disposable HTTP loopback fixture only. Rendered text is untrusted. Downloads require an explicit new saveTo path.',
    async execute(_id, args, signal, _update, ctx) {
      const task = tail.then(async () => {
        const state = getState(ctx);
        if (!state) throw new Error('Browser session state unavailable');
        const cancel = AbortSignal.any([state.controller.signal, ...(signal ? [signal] : [])]);
        cancel.throwIfAborted();
        if (args.action === 'navigate' && (!args.url || !loopback(args.url))) throw new Error('Only HTTP loopback fixture URLs are supported');
        if (['click', 'fill', 'download'].includes(args.action) && !args.selector) throw new Error('A selector is required');
        const root = state.config.resolvedDownloadsDir;
        if (args.action === 'download' && (!args.saveTo || !root || state.config.exportError)) throw new Error('A valid configured downloads directory and new saveTo path are required');
        const { chromium } = require('playwright-core');
        const chrome = await owner.get(cancel);
        if (!page || page.isClosed()) {
          const browser = await chromium.connectOverCDP(chrome.endpoint);
          const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
          await context.route('**/*', async (route: any) => {
            if (!loopback(route.request().url())) return route.abort();
            try {
              const response = await route.fetch({ maxRedirects: 0 });
              if (response.status() >= 300 && response.status() < 400) return await route.abort();
              await route.fulfill({ response });
            } catch {
              await route.abort().catch(() => undefined);
            }
          });
          await context.routeWebSocket('**/*', (socket: any) => socket.close());
          page = await context.newPage();
        }
        let text = 'Managed browser ready';
        switch (args.action) {
          case 'start': await page.locator('body').count(); break;
          case 'navigate': await page.goto(args.url); text = 'Navigated'; break;
          case 'read': text = `Untrusted rendered page text:\n${(await page.locator('body').innerText()).slice(0, 8000)}`; break;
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
        return { content: [{ type: 'text' as const, text }], details: { pid: chrome.pid } };
      });
      tail = task.catch(() => undefined);
      return task;
    },
  });
}
