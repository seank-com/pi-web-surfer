import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readManagedEndpoint } from "../src/browser.ts";

const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chromeUnavailable = await access(CHROME).then(() => false, () => "Requires installed macOS Chrome");
const worker = fileURLToPath(new URL("./fixtures/browser-lifetime-worker.ts", import.meta.url));

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function run(mode: string, profile: string, downloads: string, url: string) {
	return new Promise<string>((resolve, reject) => {
		const child = spawn(process.execPath, [...process.execArgv, worker, mode, profile, downloads, url], { stdio: ["ignore", "pipe", "pipe"] });
		let out = "";
		let err = "";
		child.stdout.on("data", (chunk) => { out += chunk; });
		child.stderr.on("data", (chunk) => { err += chunk; });
		child.once("close", (code) => code === 0 ? resolve(out) : reject(new Error(`${mode} exited ${code}\n${err}`)));
	});
}

test("shared Chrome stays up after the launching process releases and exits", { skip: chromeUnavailable, timeout: 60000 }, async () => {
	const root = await mkdtemp(join(tmpdir(), "web-surfer-lifetime-"));
	const profile = join(root, "profile");
	const downloads = join(root, "downloads");
	const server = createServer((_req, res) => {
		res.setHeader("Content-Type", "text/html");
		res.end("<!doctype html><input id=\"note\"><div id=\"shown\"></div><script>note.addEventListener('input', () => shown.textContent = note.value)</script>");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("fixture server has no port");
	const url = `http://127.0.0.1:${address.port}/form`;
	let pid = 0;
	try {
		const launched = await run("launch", profile, downloads, url);
		assert.match(launched, /RELEASED/);
		pid = (await readManagedEndpoint(profile)).pid;
		assert.equal(alive(pid), true);
		const attached = await run("attach", profile, downloads, url);
		assert.match(attached, /unsaved/);
		assert.match(attached, /CLOSED/);
		assert.equal(alive(pid), false);
	} finally {
		if (pid && alive(pid)) process.kill(pid, "SIGTERM");
		await new Promise((done) => server.close(() => done()));
		await rm(root, { recursive: true, force: true }).catch(() => undefined);
	}
});
