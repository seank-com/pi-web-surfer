import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { access, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverDatastoreBoundary } from "../src/policy.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { registerBrowserTool } from "../src/browser-tool.ts";
import { launchOwnedChrome } from "../src/browser.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionState } from "../src/tools.ts";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chromeUnavailable = await access(CHROME).then(() => false, () => 'Requires installed macOS Chrome');

function listen(): Promise<{ url: string; close: () => Promise<void> }> {
	const server = createServer((req, res) => {
		if (req.url === "/set") {
			res.setHeader("Set-Cookie", "fixture=shared; Path=/; Max-Age=3600");
			res.end("set");
			return;
		}
		if (req.url === "/read") {
			res.end(req.headers.cookie ?? "");
			return;
		}
		if (req.url === "/file") {
			res.setHeader("Content-Type", "text/html");
			res.end('<a id="dl" href="/bytes" download>download</a>');
			return;
		}
		res.setHeader("Content-Disposition", "attachment; filename=fixture.bin");
		res.end(Buffer.from("shared-bytes"));
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("fixture server has no port");
			resolve({ url: `http://127.0.0.1:${address.port}`, close: () => new Promise((done) => server.close(() => done())) });
		});
	});
}

function session(cwd: string, profile: string, downloads: string): SessionState {
	return {
		config: { config: { ...DEFAULT_CONFIG, browserProfile: profile, downloadsDir: downloads }, resolvedDownloadsDir: downloads },
		boundary: discoverDatastoreBoundary(undefined),
		controller: new AbortController(),
		configDirName: ".pi",
		lock: {} as SessionState["lock"],
		searcher: {} as SessionState["searcher"],
	};
}

function tool(state: SessionState, cwd: string) {
	let registered: { execute: (...args: any[]) => Promise<any> } | undefined;
	const pi = { on() {}, registerTool(def: { execute: (...args: any[]) => Promise<any> }) { registered = def; } } as unknown as ExtensionAPI;
	registerBrowserTool(pi, () => state);
	const ctx = { cwd } as ExtensionContext;
	return (args: Record<string, unknown>) => registered!.execute("1", args, undefined, undefined, ctx);
}

test("release hands the same tab to another workspace without reload", { skip: chromeUnavailable }, async () => {
	const root = await mkdtemp(join(tmpdir(), "web-surfer-handoff-"));
	const profile = join(root, "profile");
	const downloads = join(root, "downloads");
	const server = createServer((req, res) => {
		res.setHeader("Content-Type", "text/html");
		if (req.url?.includes("other")) { res.end("<html><body>unrelated-tab</body></html>"); return; }
		res.end(`<!doctype html><input id="note"><div id="shown"></div><div id="boot">1</div><script>
note.addEventListener('input', () => shown.textContent = note.value);
if (sessionStorage.getItem('boot')) boot.textContent = String(Number(sessionStorage.getItem('boot')) + 1);
sessionStorage.setItem('boot', boot.textContent);
</script>`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("fixture server has no port");
	const url = `http://127.0.0.1:${address.port}/form`;
	const first = tool(session(join(root, "a"), profile, downloads), join(root, "a"));
	const second = tool(session(join(root, "b"), profile, downloads), join(root, "b"));
	try {
		await first({ action: "navigate", url });
		await first({ action: "fill", selector: "#note", text: "unsaved" });
		const { chromium } = createRequire(import.meta.url)("playwright-core");
		const recorded = (await readFile(join(`${profile}.lock`, "endpoint"), "utf8")).trim();
		const extra = await chromium.connectOverCDP(recorded);
		await extra.contexts()[0].newPage().then((tab: { goto(url: string): Promise<unknown> }) => tab.goto(`${url}?other`));
		await extra.close();
		await first({ action: "release" });
		await assert.rejects(first({ action: "fill", selector: "#note", text: "nope" }), /already owned/);
		const realEndpoint = await readFile(join(`${profile}.lock`, "endpoint"), "utf8");
		await writeFile(join(`${profile}.lock`, "endpoint"), "ws://127.0.0.1:1/devtools/browser/not-a-real-browser\n");
		await assert.rejects(second({ action: "attach" }));
		await writeFile(join(`${profile}.lock`, "endpoint"), realEndpoint);
		await second({ action: "attach" });
		const during = await second({ action: "read" });
		assert.match(during.content[0].text, /unsaved/);
		assert.doesNotMatch(during.content[0].text, /unrelated-tab/);
		assert.doesNotMatch(during.content[0].text, /\n2\n/);
		await second({ action: "close" });
		await first({ action: "navigate", url });
		await first({ action: "close" });
		await assert.rejects(access(`${profile}.lock`));
	} finally {
		await first({ action: "close" }).catch(() => undefined);
		await second({ action: "close" }).catch(() => undefined);
		await new Promise((done) => server.close(() => done()));
		for (let attempt = 0; attempt < 10; attempt++) {
			try { await rm(root, { recursive: true, force: true }); break; } catch (error) { if (attempt === 9) throw error; await new Promise((resolve) => setTimeout(resolve, 50)); }
		}
	}
});

test("shared profile keeps a fixture cookie across projects and a download uses the common root", { skip: chromeUnavailable }, async () => {
	const root = await mkdtemp(join(tmpdir(), "web-surfer-shared-"));
	const profile = join(root, "profile");
	const downloads = join(root, "downloads");
	const projectA = join(root, "a");
	const projectB = join(root, "b");
	const fixture = await listen();
	const first = tool(session(projectA, profile, downloads), projectA);
	const alias = join(root, 'alias');
	await symlink(root, alias, 'dir');
	const sharedViaAlias = join(alias, 'profile');
	const second = tool(session(projectB, sharedViaAlias, downloads), projectB);
	try {
		await first({ action: "navigate", url: `${fixture.url}/set` });
		await assert.rejects(second({ action: "start" }), /already owned/);
		await first({ action: "close" });
		await second({ action: "navigate", url: `${fixture.url}/read` });
		const read = await second({ action: "read" });
		assert.match(read.content[0].text, /fixture=shared/);
		await second({ action: "navigate", url: `${fixture.url}/file` });
		await second({ action: "download", selector: "#dl", saveTo: "fixture.bin" });
		assert.equal(await readFile(join(downloads, "fixture.bin"), "utf8"), "shared-bytes");
		await second({ action: "close" });
	} finally {
		await first({ action: "close" }).catch(() => undefined);
		await second({ action: "close" }).catch(() => undefined);
		await fixture.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("disposable Chrome close removes its temporary profile", { skip: chromeUnavailable }, async () => {
	const chrome = await launchOwnedChrome(CHROME);
	assert.equal(typeof chrome.pid, "number");
	await chrome.close();
	assert.equal(chrome.exited(), true);
	await assert.rejects(access(chrome.profile));
});
