import { discoverDatastoreBoundary } from "../../src/policy.ts";
import { DEFAULT_CONFIG } from "../../src/config.ts";
import { registerBrowserTool } from "../../src/browser-tool.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionState } from "../../src/tools.ts";

const [mode, profile, downloads, url] = process.argv.slice(2);
const state: SessionState = {
	config: { config: { ...DEFAULT_CONFIG, browserProfile: profile, downloadsDir: downloads }, resolvedDownloadsDir: downloads },
	boundary: discoverDatastoreBoundary(undefined),
	controller: new AbortController(),
	configDirName: ".pi",
	lock: {} as SessionState["lock"],
	searcher: {} as SessionState["searcher"],
};
let registered: { execute: (...args: any[]) => Promise<any> } | undefined;
const pi = { on() {}, registerTool(def: { execute: (...args: any[]) => Promise<any> }) { registered = def; } } as unknown as ExtensionAPI;
registerBrowserTool(pi, () => state);
const run = (args: Record<string, unknown>) => registered!.execute("1", args, undefined, undefined, { cwd: profile } as ExtensionContext);

if (mode === "launch") {
	await run({ action: "navigate", url });
	await run({ action: "fill", selector: "#note", text: "unsaved" });
	await run({ action: "release" });
	process.stdout.write("RELEASED\n");
} else {
	await run({ action: "attach" });
	const read = await run({ action: "read" });
	process.stdout.write(`${read.content[0].text}\n`);
	await run({ action: "close" });
	process.stdout.write("CLOSED\n");
}
