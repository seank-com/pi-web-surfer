import { constants as fsConstants } from "node:fs";
import { existsSync, lstatSync } from "node:fs";
import { lstat, mkdir, open, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type { ConfigLoadResult, FetchConfig } from "./config.ts";
import { BODY_BYTES_CEILING, CHUNK_BYTES_CEILING, DEFAULT_CONFIG, DEFAULT_DOWNLOADS_DIR, resolveConfiguredPath } from "./config.ts";
import {
	CancelledError,
	KeyLock,
	isCancelledError,
	isExpired,
	markLatest,
	publishArtifact,
	readArtifactMeta,
	readLatest,
	readRepresentation,
	readSourceBytes,
	requestDir,
	storeRepresentation,
	type ArtifactMeta,
} from "./artifacts.ts";
import { represent, isHtmlContent } from "./extract.ts";
import { ConversionError } from './conversion.ts';
import { artifactFilename, artifactText, deriveArtifact } from './derived.ts';
import { pathRequestIdentity, projectHash, urlRequestIdentity } from "./identity.ts";
import { BoundaryError, checkDestination, protectionMode, validateBoundary, type DatastoreBoundary } from "./policy.ts";
import { httpFetch, validateOrigin, TransportError } from "./transport.ts";
import { resolveTopLevelTemplateAsync, isTemplateError } from "./templates.ts";
import type { FetchDetails, ToolOutput, Warning } from "./types.ts";

/**
 * web_fetch orchestration. Combines config, request identity, transport,
 * extraction, artifact storage, template injection, and the datastore
 * destination boundary. See docs/design.md for the full contract.
 */

export interface FetchRequest {
	url?: string;
	filePath?: string;
	method?: string;
	headers?: Record<string, string>;
	body?: string;
	mode?: "readable" | "raw";
	offset?: number;
	chunkBytes?: number;
	maxBodyBytes?: number;
	artifactId?: string;
	refresh?: boolean;
	saveTo?: string;
	operation?: 'convert' | 'zip-list';
	memberIndex?: number;
	view?: 'page' | 'artifact';
}

export interface FetchEnvironment {
	cwd: string;
	configDirName?: string;
	config: ConfigLoadResult;
	boundary: DatastoreBoundary;
	lock: KeyLock;
	signal?: AbortSignal;
	/** Test seam: DNS override for the deny policy. */
	lookupImpl?: (hostname: string) => Promise<string[]>;
}

export type FetchResult = ToolOutput<FetchDetails>;

function configInvalid(message: string | undefined): FetchResult {
	const reason = message ?? "unknown";
	return {
		content: [{ type: "text", text: `[web_fetch unavailable] config_invalid: ${reason}. Network operations are disabled until the project configuration is corrected.` }],
		details: { ok: false, code: "config_invalid", sourceUrl: "" },
	};
}

async function knownStartupFailure(env: FetchEnvironment): Promise<FetchResult | undefined> {
	if (env.config.exportError) {
		return fail("config_invalid", `${env.config.exportError} Fetch and export stay disabled until the downloads directory is corrected.`);
	}
	if (env.boundary.inspect) {
		try {
			const found = await env.boundary.inspect(env.signal);
			if (env.signal?.aborted) return fail("cancelled", "operation cancelled before fetch");
			if (found.mode === "incompatible") {
				return fail("destination_blocked", found.warning ?? "datastore protection is not usable");
			}
		} catch (error) {
			if (env.signal?.aborted) return fail("cancelled", "operation cancelled before fetch");
			throw error;
		}
		return undefined;
	}
	const mode = protectionMode(env.boundary);
	if (mode === "incompatible") {
		return fail("destination_blocked", env.boundary.warning ?? env.boundary.reason ?? "datastore protection is not usable");
	}
	return undefined;
}

export async function executeFetch(req: FetchRequest, env: FetchEnvironment): Promise<FetchResult> {
	const blocked = await knownStartupFailure(env);
	if (blocked) return blocked;
	const projectHashValue = projectHash(env.cwd);
	const configDirName = env.configDirName ?? ".pi";
	const configDir = path.join(env.cwd, configDirName);
	const mode = req.mode ?? "readable";
	if(req.refresh&&req.offset)return fail('invalid_input','refresh cannot be combined with a nonzero offset');
	if(req.memberIndex!==undefined&&(req.operation!=='convert'||!Number.isSafeInteger(req.memberIndex)||req.memberIndex<0))return fail('invalid_input','memberIndex requires operation convert and a nonnegative entry index');

	// ---- input validation (config-invalid only blocks network ops) ----
	if (req.artifactId) {
		if (req.url !== undefined || req.filePath !== undefined) {
			return fail("artifact_error", `artifactId cannot be combined with url or path: omit both and page by artifactId only`);
		}
		if (req.refresh) {
			return fail("invalid_input", "refresh cannot be combined with an existing artifactId");
		}
		return executePaging(req, env, projectHashValue, mode);
	}

	const hasUrl = req.url !== undefined;
	const hasPath = req.filePath !== undefined;
	if (hasUrl === hasPath) {
		return fail("malformed_url", "exactly one of url or path is required");
	}
	if (!hasUrl && env.config.invalid) {
		// Local path reads are not network operations; they proceed.
	} else if (hasUrl && env.config.invalid) {
		return configInvalid(env.config.invalid);
	}

	const cfg: FetchConfig = env.config.config?.fetch ?? DEFAULT_CONFIG.fetch;
	const maxBodyBytes = hasUrl ? positiveIntOr(req.maxBodyBytes, cfg.maxBodyBytes) : cfg.maxBodyBytes;
	if (maxBodyBytes === undefined || maxBodyBytes > BODY_BYTES_CEILING) {
		return fail("invalid_input", `maxBodyBytes must be a positive integer at most ${BODY_BYTES_CEILING}`);
	}
	const chunkBytes = positiveIntOr(req.chunkBytes, cfg.chunkBytes);
	if (chunkBytes === undefined || chunkBytes > CHUNK_BYTES_CEILING) {
		return fail("invalid_input", `chunkBytes must be a positive integer at most ${CHUNK_BYTES_CEILING}`);
	}
	if (req.offset !== undefined && (!Number.isSafeInteger(req.offset) || req.offset < 0)) {
		return fail("invalid_offset", "offset must be a nonnegative safe integer byte offset");
	}
	const method = (req.method ?? "GET").toUpperCase();
	if (!["GET", "POST", "PUT"].includes(method)) {
		return fail("invalid_input", `method must be GET, POST, or PUT`);
	}

	let body: string | undefined;
	let headers: Record<string, string> = {};
	const warnings: Warning[] = [];
	if (req.body !== undefined || req.headers !== undefined) {
		if (method === "GET") {
			return fail("invalid_input", "body and headers require POST or PUT");
		}
		try {
			if (req.body !== undefined) {
				const resolved = await resolveTopLevelTemplateAsync(req.body, process.env,{cwd:env.cwd,artifact:id=>artifactText(id,env)});
				if (resolved.missingEnv) {
					return fail("env_unavailable", `environment variable for {{env:${resolved.missingEnv}}} is not set`);
				}
				body = resolved.value;
				for (const w of resolved.warnings) warnings.push({ code: "template_error", message: w.message });
			}
			for (const [k, v] of Object.entries(req.headers ?? {})) {
				const resolved = await resolveTopLevelTemplateAsync(v, process.env,{cwd:env.cwd,artifact:id=>artifactText(id,env)});
				if (resolved.missingEnv) {
					return fail("env_unavailable", `environment variable for {{env:${resolved.missingEnv}}} is not set (header ${k})`);
				}
				headers[k] = resolved.value;
				for (const w of resolved.warnings) warnings.push({ code: "template_error", message: w.message });
			}
		} catch (err) {
			if(env.signal?.aborted)return fail('cancelled','Template expansion cancelled');
			if (isTemplateError(err)) {
				return fail("template_error", `template resolution failed: ${err.message}`);
			}
			throw err;
		}
	}

	const identity = hasPath
		? await pathReadIdentity(req.filePath!, env.cwd)
		: urlRequestIdentity({ url: req.url!, method, headers, body });
	if (!identity) {
		return fail("artifact_error", `cannot read local path: ${req.filePath}`);
	}

	const keyLockKey = `${projectHashValue}/${identity.key}`;
	try {
		return await env.lock.run(keyLockKey, env.signal, async () => {
			try{await validateBoundary(env.boundary,requestDir(projectHashValue,identity.key),env.signal);}catch(error){if(env.signal?.aborted)throw new CancelledError();return fail('destination_blocked',error instanceof BoundaryError?error.message:'Cache placement cannot be verified outside datastore roots');}
			// Storage identity is not permission to reuse an injected request.
			if (!req.refresh && (hasPath || (method==='GET'&&req.body===undefined&&!Object.keys(req.headers??{}).length))) {
				const latestId = await readLatest(projectHashValue, identity.key);
				if (latestId) {
					const meta = await readArtifactMeta(projectHashValue, identity.key, latestId);
					const reusable =
						meta &&
						!isExpired(meta) &&
						((meta.sourceKind === "path") ||
							// Automatic reuse applies only to plain GET responses (D14):
							// error bodies are not reused for a new URL-only read (D4).
							(meta.httpStatus === undefined || (meta.httpStatus>=200&&meta.httpStatus<300))&&!meta.sizeCapped);
					if (reusable) {
						return serveFromArtifact(meta!, env, projectHashValue, mode, req.offset ?? 0, chunkBytes, warnings, req.saveTo, configDir, req);
					}
				}
			}

			// ---- new fetch / read ----
			let meta: Omit<ArtifactMeta, "artifactId" | "fetchedAt" | "expiresAt">;
			let sourceBytes: Buffer;
			if (hasPath) {
				const read = await readLocalFile(req.filePath!, env.cwd, env.signal);
				if ("error" in read) return read.error;
				meta = {
					requestKey: identity.key,
					projectHash: projectHashValue,
					sourceKind: "path",
					filePath: read.absolute,
					contentType: read.contentType,
					sizeBytes: read.bytes.length,
				};
				sourceBytes = read.bytes;
			} else {
				try {
					const transport = await httpFetch({
						url: req.url!,
						method,
						headers,
						body,
						config: { ...cfg, maxBodyBytes },
						signal: env.signal,
						lookupImpl: env.lookupImpl,
					});
					meta = {
						requestKey: identity.key,
						projectHash: projectHashValue,
						sourceKind: "url",
						sourceUrl: req.url,
						finalUrl: transport.finalUrl,
						method,
						httpStatus: transport.status,
						contentType: transport.headers["content-type"],
						sizeBytes: transport.body.length,
						...(transport.sizeActual !== undefined ? { sizeActual: transport.sizeActual } : {}),
						...(transport.sizeCapped ? { sizeCapped: true } : {}),
					};
					sourceBytes = transport.body;
					if (transport.status <200 || transport.status >= 300) {
						warnings.push({ code: "http_error", message: `HTTP ${transport.status} from ${transport.finalUrl}; body retained` });
					}
				} catch (err) {
					if (err instanceof TransportError) {
						const extra=err.extra?` (${err.extra.declaredBytes!==undefined?'declared '+err.extra.declaredBytes:'read '+err.extra.bytesRead} bytes, cap ${maxBodyBytes})`:'';
						return fail(err.code,`${err.message}${extra}`,err.extra?{bytesRead:err.extra.bytesRead,capBytes:maxBodyBytes}:{});
					}
					if (err instanceof CancelledError || isCancelledError(err) || env.signal?.aborted) {
						return fail("cancelled", "fetch cancelled before completion; no artifact was published");
					}
					throw err;
				}
			}

			const published = await publishArtifact(projectHashValue, identity.key, meta, sourceBytes,{signal:env.signal,validate:absolute=>validateBoundary(env.boundary,absolute,env.signal)});
			env.signal?.throwIfAborted();
			await markLatest(projectHashValue, identity.key, published.artifactId,{signal:env.signal,validate:absolute=>validateBoundary(env.boundary,absolute,env.signal)});
			return serveFromArtifact(published, env, projectHashValue, mode, req.offset ?? 0, chunkBytes, warnings, req.saveTo, configDir, req);
		});
	} catch (err) {
		if(err instanceof BoundaryError)return fail('destination_blocked',err.message);
		if (err instanceof CancelledError || isCancelledError(err) || env.signal?.aborted) {
			return fail("cancelled", "operation cancelled; unfinished work was cleaned up");
		}
		throw err;
	}
}

// ---------------------------------------------------------------------------
// Local path reads
// ---------------------------------------------------------------------------

async function pathReadIdentity(p: string, cwd: string): Promise<{ key: string; description: string } | undefined> {
	try {
		const absolute = path.resolve(cwd, p);
		const info = await stat(absolute);
		return pathRequestIdentity({ path: absolute, size: info.size, mtimeMs: info.mtimeMs });
	} catch {
		return undefined;
	}
}

async function readLocalFile(
	p: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<
	| { bytes: Buffer; absolute: string; contentType?: string }
	| { error: FetchResult }
> {
	const absolute = path.isAbsolute(p) ? p : path.resolve(cwd, p);
	try {
		const info = await lstat(absolute);
		if (info.isSymbolicLink() || !info.isFile()) {
			return { error: fail("artifact_error", `path is not a regular file: ${p}`) };
		}
		signal?.throwIfAborted();
		const handle = await open(absolute, "r");
		try {
			const bytes = await handle.readFile({ signal });
			signal?.throwIfAborted();
			const ext = absolute.toLowerCase().split(".").pop();
			const contentType =
				ext === "html" || ext === "htm" ? "text/html" : ext === "xml" ? "application/xml" : ext === "json" ? "application/json" : ext === "txt" || ext === "md" ? "text/plain" : undefined;
			return { bytes, absolute, contentType };
		} finally {
			await handle.close();
		}
	} catch (err) {
		signal?.throwIfAborted();
		return { error: fail("artifact_error", `cannot read path: ${p}`) };
	}
}

// ---------------------------------------------------------------------------
// Serving: representations, paging, saveTo
// ---------------------------------------------------------------------------

async function serveFromArtifact(
	meta: ArtifactMeta,
	env: FetchEnvironment,
	projectHashValue: string,
	mode: "readable" | "raw",
	offset: number,
	chunkBytes: number,
	warnings: Warning[],
	saveTo: string | undefined,
	configDir: string,
	request: FetchRequest = {},
): Promise<FetchResult> {
	if(meta.sizeCapped)return fail('artifact_unavailable','Artifact contains an incomplete prior response; start a fresh fetch');
	env.signal?.throwIfAborted();
	if(meta.sourceUrl){
		if(env.config.invalid)return configInvalid(env.config.invalid);
		try{await validateOrigin(meta.sourceUrl!,env.config.config!.fetch.privateNetworks,env.lookupImpl);if(meta.finalUrl&&meta.finalUrl!==meta.sourceUrl)await validateOrigin(meta.finalUrl,env.config.config!.fetch.privateNetworks,env.lookupImpl);}catch(error){if(error instanceof TransportError)return fail(error.code,error.message);throw error;}
	}
	try{await validateBoundary(env.boundary,requestDir(projectHashValue,meta.requestKey),env.signal);}catch(error){if(env.signal?.aborted)throw new CancelledError();return fail('destination_blocked',error instanceof BoundaryError?error.message:'Cache ownership policy unavailable or destination owned');}
	const sourceBytes = await readSourceBytes(projectHashValue, meta.requestKey, meta.artifactId);
	env.signal?.throwIfAborted();
	if (sourceBytes === undefined) {
		return fail("artifact_unavailable", `artifact ${meta.artifactId} no longer exists (expired or cleaned up); start again`);
	}

	const filename=artifactFilename(meta),documentType=meta.contentType?.split(';')[0]?.trim().toLowerCase();
	if(request.operation!==undefined||(meta.sourceKind!=='derived'&&mode==='readable'&&(isHtmlContent(meta.contentType,filename)||/\.(pdf|docx)$/i.test(filename)||documentType==='application/pdf'||documentType?.includes('wordprocessingml')))){
		try{
			const derived=await deriveArtifact(meta,sourceBytes,request,env);
			const saved=saveTo?await performSaveTo(saveTo,meta,sourceBytes,env,configDir):undefined;
			if(saved?.error)warnings.push({code:saved.code??'save_failed',message:saved.error});
			const result=await serveFromArtifact(derived,env,projectHashValue,'raw',offset,chunkBytes,warnings,undefined,configDir,{view:request.view});
			if(saved?.savedPath){result.details.savedPath=saved.savedPath;result.content.push({type:'text',text:savedArtifactReceipt(saved.savedPath,meta,sourceBytes.length)});}
			return result;
		}catch(error){if(env.signal?.aborted||error instanceof BoundaryError)throw error;if(error instanceof ConversionError)return fail('conversion_failed',`${error.message}; original artifact ${meta.artifactId} retained`,{artifactId:error.artifact?.artifactId??meta.artifactId,sourceArtifactId:meta.artifactId,provenance:error.artifact?.provenance});throw error;}
	}
	if(request.view==='artifact'){
		const saved=saveTo?await performSaveTo(saveTo,meta,sourceBytes,env,configDir):undefined;
		if(saved?.error)warnings.push({code:saved.code??'save_failed',message:saved.error});
		return{content:[{type:'text',text:[fetchHeader(meta),`[artifact ${meta.artifactId}; ${meta.sizeBytes} bytes retained; no source text returned]`,...(saved?.savedPath?[savedArtifactReceipt(saved.savedPath,meta,sourceBytes.length)]:[]),...warnings.map(w=>`[warning: ${w.message}]`)].join('\n')}],details:{ok:true,sourceUrl:meta.sourceUrl??meta.filePath??'',finalUrl:meta.finalUrl,path:meta.filePath,method:meta.method,httpStatus:meta.httpStatus,contentType:meta.contentType,fetchedAt:meta.fetchedAt,mode,...(meta.sourceKind==='derived'?{totalTextBytes:meta.sizeBytes}:{}),artifactId:meta.artifactId,sourceArtifactId:meta.provenance?.sourceArtifactId,provenance:meta.provenance,sizeBytes:meta.sizeBytes,returnedBytes:0,...(saved?.savedPath?{savedPath:saved.savedPath}:{}),warnings}};
	}
	let text = await readRepresentation(projectHashValue, meta.requestKey, meta.artifactId, mode);
	if (text === undefined) {
		if(meta.sourceKind==='derived')text=sourceBytes;
		else {
			const representation=await represent({bytes:sourceBytes,contentType:meta.contentType,sourcePath:meta.filePath},mode);
			if(representation.kind==='text')text=representation.text;
		}
		if(text!==undefined)await storeRepresentation(projectHashValue,meta.requestKey,meta.artifactId,mode,text,{signal:env.signal,validate:absolute=>validateBoundary(env.boundary,absolute,env.signal)});
	}
	const binary=text===undefined;

	if (binary) {
		const saveToResult = saveTo ? await performSaveTo(saveTo, meta, sourceBytes, env, configDir) : undefined;
		if (saveTo && saveToResult?.error) {
			warnings.push({ code: saveToResult.code ?? "save_failed", message: `${saveToResult.error}. Artifact ${meta.artifactId} remains available.` });
		}
		const base: FetchDetails = {
			ok: true,
			sourceUrl: meta.sourceUrl ?? meta.filePath ?? "",
			finalUrl: meta.finalUrl,
			...(meta.filePath ? { path: meta.filePath } : {}),
			method: meta.method,
			httpStatus: meta.httpStatus,
			contentType: meta.contentType,
			fetchedAt: meta.fetchedAt,
			artifactId: meta.artifactId,
			mode,
			sizeBytes: meta.sizeBytes,
			...(meta.sizeActual !== undefined ? { sizeActual: meta.sizeActual } : {}),
			...(meta.sizeCapped ? { sizeCapped: true } : {}),
			...(saveToResult?.savedPath ? { savedPath: saveToResult.savedPath } : {}),
			binary: true,
			sourceArtifactId:meta.provenance?.sourceArtifactId,
			provenance:meta.provenance,
			warnings,
		};
		const textOut = [
			fetchHeader(meta),
			`[binary content: ${meta.contentType ?? "unknown type"}, ${meta.sizeBytes} bytes stored as artifact ${meta.artifactId}; no inline text]`,
			...(saveToResult?.savedPath ? [`[saved: ${saveToResult.savedPath}]`] : []),
			...warnings.map((w) => `[warning: ${w.message}]`),
		].join("\n");
		return { content: [{ type: "text", text: textOut }], details: base };
	}

	const totalBytes = text!.length;
	if (offset > totalBytes) {
		return fail("invalid_offset", `offset ${offset} is past the end of the served text (${totalBytes} bytes)`);
	}
	if (offset < totalBytes && isContinuationByte(text!, offset)) {
		return fail("invalid_offset", `offset ${offset} lands in the middle of a UTF-8 character`);
	}
	if (offset === totalBytes) {
		const saved=saveTo?await performSaveTo(saveTo,meta,sourceBytes,env,configDir):undefined;
		if(saved?.error)warnings.push({code:saved.code??'save_failed',message:saved.error});
		// EOF remains a valid save operation on the pinned source artifact.
		return finishPage({
			details: {
				ok: true,
				sourceUrl: meta.sourceUrl ?? meta.filePath ?? "",
				finalUrl: meta.finalUrl,
				...(meta.filePath ? { path: meta.filePath } : {}),
				method: meta.method,
				httpStatus: meta.httpStatus,
				contentType: meta.contentType,
				fetchedAt: meta.fetchedAt,
				artifactId: meta.artifactId,
				mode,
				totalTextBytes: totalBytes,
				returnedBytes: 0,
				...(saved?.savedPath?{savedPath:saved.savedPath}:{}),
				offset,
				endOfFile: true,
				sizeBytes: meta.sizeBytes,
				...(meta.sizeActual !== undefined ? { sizeActual: meta.sizeActual } : {}),
				warnings,
			},
			meta,
			text: "",
			endOfFile: true,
			saveToResult: saved,
		});
	}

	const pageEnd = Math.min(offset + chunkBytes, totalBytes);
	// Never split a codepoint at the page end: if the cut byte is a UTF-8
	// continuation byte, step back to the start of that codepoint (D8).
	let end = pageEnd;
	if (end < totalBytes && isContinuationByte(text!, end)) {
		while (end > offset && isContinuationByte(text!, end)) end--;
	}
	if(end===offset)return fail('invalid_input','chunkBytes cannot contain the next complete UTF-8 character');
	const page = text!.subarray(offset, end);
	const nextOffset = offset + page.length;
	const endOfFile = nextOffset >= totalBytes;

	const saveToResult = saveTo ? await performSaveTo(saveTo, meta, sourceBytes, env, configDir) : undefined;
	if (saveTo && saveToResult?.error) {
		// A failed save does not destroy the downloaded evidence (D5):
		// the fetch content is still served; the failure is a warning.
		warnings.push({ code: saveToResult.code ?? "save_failed", message: `${saveToResult.error}. Artifact ${meta.artifactId} remains available.` });
	}

	return finishPage({
		details: {
			ok: true,
			sourceUrl: meta.sourceUrl ?? meta.filePath ?? "",
			finalUrl: meta.finalUrl,
			...(meta.filePath ? { path: meta.filePath } : {}),
			method: meta.method,
			httpStatus: meta.httpStatus,
			contentType: meta.contentType,
			fetchedAt: meta.fetchedAt,
			artifactId: meta.artifactId,
			mode,
			totalTextBytes: totalBytes,
			returnedBytes: page.length,
			offset,
			...(endOfFile ? { endOfFile: true } : { nextOffset }),
			...(saveToResult?.savedPath ? { savedPath: saveToResult.savedPath } : {}),
			sizeBytes: meta.sizeBytes,
			...(meta.sizeActual !== undefined ? { sizeActual: meta.sizeActual } : {}),
			...(meta.sizeCapped ? { sizeCapped: true } : {}),
			warnings,
		},
		meta,
		text: page.toString("utf8"),
		endOfFile,
		nextOffset: endOfFile ? undefined : nextOffset,
		saveToResult,
	});
}

function finishPage(args: {
	details: FetchDetails;
	meta: ArtifactMeta;
	text: string;
	endOfFile?: boolean;
	nextOffset?: number;
	saveToResult?: { savedPath?: string; error?: string };
}): FetchResult {
	args.details.provenance=args.meta.provenance;
	args.details.sourceArtifactId=args.meta.provenance?.sourceArtifactId;
	const lines: string[] = [fetchHeader(args.meta)];
	if (args.text.length > 0) lines.push(args.text);
	if (args.endOfFile) {
		lines.push(`[end of content: ${args.details.totalTextBytes} bytes served total]`);
	} else {
		lines.push(
			`[page: ${args.details.returnedBytes} bytes from offset ${args.details.offset} of ${args.details.totalTextBytes} total; continue with web_fetch {"artifactId": "${args.meta.artifactId}", "offset": ${args.nextOffset}}]`,
		);
	}
	if (args.saveToResult?.savedPath) {
		lines.push(`[saved: ${args.saveToResult.savedPath} (source bytes; paging artifact ${args.meta.artifactId} preserved)]`);
	}
	for (const w of args.details.warnings ?? []) {
		lines.push(`[warning: ${w.message}]`);
	}
	if (args.text.includes("Enable JavaScript and cookies to continue")) {
		lines.push("[advisory: This page asks for JavaScript. Try the browser tool for the rendered page. Do not launch it automatically, retry, or work around access control.]");
	}
	return { content: [{ type: "text", text: lines.join("\n") }], details: args.details };
}

function savedArtifactReceipt(savedPath:string,meta:ArtifactMeta,byteCount:number):string {
	const kind=meta.sourceKind==='derived'?(meta.provenance?.operation==='convert'?'converted artifact bytes':'derived artifact bytes'):meta.sourceKind==='zip-member'?'selected ZIP member bytes':'original source bytes';
	return `[saved: ${savedPath}; ${kind}; ${byteCount} bytes]`;
}

function fetchHeader(meta: ArtifactMeta): string {
	const status = meta.httpStatus !== undefined ? `HTTP ${meta.httpStatus}` : "local file";
	const type = meta.contentType ?? "unknown type";
	const where = meta.sourceUrl ? `${meta.method ?? "GET"} ${meta.sourceUrl}` : `file:${meta.filePath}`;
	const p=meta.provenance;
	return `[fetch] ${where} (${status}, ${type}, ${meta.sizeBytes} bytes, ${meta.fetchedAt}) artifact=${meta.artifactId}`+(p?`\n[provenance: ${p.operation}; sourceArtifactId=${p.sourceArtifactId}; sourceSha256=${p.sourceSha256}; engine=${p.engine}${p.engineVersion?' '+p.engineVersion:''}${p.member?'; member='+JSON.stringify(p.member):''}]`:'');
}

function isContinuationByte(text: Buffer, offset: number): boolean {
	const b = text[offset];
	return b !== undefined && b >= 0x80 && b <= 0xbf;
}

// ---------------------------------------------------------------------------
// saveTo
// ---------------------------------------------------------------------------

function effectiveDownloadsRoot(env: FetchEnvironment): string {
	if (env.config.resolvedDownloadsDir) return env.config.resolvedDownloadsDir;
	const spelling = env.config.config?.downloadsDir;
	return resolveConfiguredPath(spelling && spelling.length > 0 ? spelling : DEFAULT_DOWNLOADS_DIR, env.cwd);
}

async function performSaveTo(
	relative: string | undefined,
	meta: ArtifactMeta,
	sourceBytes: Buffer,
	env: FetchEnvironment,
	configDir: string,
): Promise<{ savedPath?: string; error?: string; code?: "destination_blocked" | "save_failed" }> {
	return performSaveToImpl(relative, effectiveDownloadsRoot(env), configDir, env.boundary, sourceBytes,env.signal);
}

export async function performSaveToImpl(
	saveTo: string | undefined,
	downloadsRoot: string,
	configDir: string,
	boundary: DatastoreBoundary,
	sourceBytes: Buffer,
	signal?:AbortSignal,
): Promise<{ savedPath?: string; error?: string; code?: "destination_blocked" | "save_failed" }> {
	if (!saveTo) return {};
	const absolute = path.isAbsolute(saveTo) ? path.resolve(saveTo) : path.resolve(downloadsRoot, saveTo);
	const escaped = symlinkEscape(downloadsRoot, absolute);
	if (escaped) return { error: escaped, code: "destination_blocked" };

	const precheck = checkDestination({
		absolute,
		downloadsRoot,
		configDir,
		boundary,
		exists: pathExistsSync(absolute),
		isSymlink: isSymlinkSync(absolute),
	});
	if (!precheck.ok) {
		return { error: precheck.reason ?? "destination blocked", code: "destination_blocked" };
	}

	const policy=async()=>{try{await validateBoundary(boundary,absolute,signal);return undefined;}catch{signal?.throwIfAborted();return {error:'Destination policy unavailable or datastore-owned',code:'destination_blocked' as const};}};
	const before=await policy();if(before)return before;
	let created=false;
	// Revalidate after directory creation, immediately before exclusive publication.
	try {
		await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
		const publication=await policy();if(publication)return publication;
		signal?.throwIfAborted();
		const handle = await open(absolute, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
		created=true;
		try {
			await handle.writeFile(sourceBytes);
			signal?.throwIfAborted();
		} finally {
			await handle.close();
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "EEXIST") {
			return { error: "destination already exists; saveTo never overwrites", code: "destination_blocked" };
		}
		if(created)await unlink(absolute).catch(()=>undefined);
		signal?.throwIfAborted();
		return { error: 'Save failed; cached artifact preserved', code: "save_failed" };
	}

	return { savedPath: saveTo };
}

function symlinkEscape(root: string, absolute: string): string | undefined {
	const rel = path.relative(root, absolute);
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "destination is outside the downloads directory";
	let current = root;
	try {
		if (lstatSync(root).isSymbolicLink()) return "downloads directory must not be a symlink";
		if (!lstatSync(root).isDirectory()) return `downloads path is not a directory: ${root}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return `downloads directory is not accessible: ${root}`;
	}
	for (const part of rel.split(path.sep).filter(Boolean)) {
		current = path.join(current, part);
		try {
			if (lstatSync(current).isSymbolicLink()) return "destination must not traverse a symlink";
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function pathExistsSync(p: string): boolean {
	return existsSync(p);
}

function isSymlinkSync(p: string): boolean {
	try {
		return lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}

function positiveIntOr(value: unknown, fallback: number): number | undefined {
	if (value === undefined) return fallback;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return undefined;
	return value;
}

function fail(code: FetchDetails["code"], message: string,extra:Pick<FetchDetails,'bytesRead'|'capBytes'|'artifactId'|'sourceArtifactId'|'provenance'>={}): FetchResult {
	return {
		content: [{ type: "text", text: `[web_fetch failed] ${code}: ${message}` }],
		details: { ok: false, code, sourceUrl: "",...extra },
	};
}

async function executePaging(
	req: FetchRequest,
	env: FetchEnvironment,
	projectHashValue: string,
	mode: "readable" | "raw",
): Promise<FetchResult> {
	const blocked = await knownStartupFailure(env);
	if (blocked) return blocked;
	const artifactId = req.artifactId!;
	// The artifact id encodes its request key: <requestKey>-<timestamp><rand>.
	const dash = artifactId.indexOf("-");
	if (!/^[a-f0-9]{32}-[a-z0-9]+$/.test(artifactId)) return Promise.resolve(fail("artifact_error", `unknown artifactId: ${artifactId}`));
	const requestKey = artifactId.slice(0, dash);
	const id = artifactId.slice(dash + 1);
	const offset = req.offset ?? 0;
	if (offset < 0 || !Number.isSafeInteger(offset)) {
		return Promise.resolve(fail("invalid_offset", "offset must be a nonnegative safe integer byte offset"));
	}
	const cfg = env.config.config?.fetch ?? DEFAULT_CONFIG.fetch;
	const chunkBytes = positiveIntOr(req.chunkBytes, cfg.chunkBytes);
	if(chunkBytes===undefined||chunkBytes>CHUNK_BYTES_CEILING)return Promise.resolve(fail('invalid_input','Invalid chunkBytes page budget'));
	const warnings: Warning[] = [];
	return env.lock.run(`${projectHashValue}/${requestKey}`,env.signal,async () => {
		const meta = await readArtifactMeta(projectHashValue, requestKey, artifactId);
		if (!meta || isExpired(meta)) {
			return fail("artifact_unavailable", `artifact ${artifactId} is not available (expired, cleaned up, or unknown); start again deliberately`);
		}
		return serveFromArtifact(meta, env, projectHashValue, mode, offset, chunkBytes, warnings, req.saveTo, path.join(env.cwd, env.configDirName ?? ".pi"), req);
	}).catch(error=>{if(error instanceof BoundaryError)return fail('destination_blocked',error.message);if(env.signal?.aborted||error instanceof CancelledError)return fail('cancelled','Operation cancelled');throw error;});
}
