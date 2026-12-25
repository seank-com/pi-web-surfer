# Web surfer

`web_fetch` and `web_search` for Pi, plus an explicit `web_browser` for visible
local Chrome. `web_fetch` downloads a URL (or reads a local file) into a
protected temporary artifact and serves bounded pages without re-downloading;
`web_search` searches the web via Google grounding with a keyless DuckDuckGo
fallback. This document is the product contract the package implements.

Cache placement and `saveTo` use the active pi-markdown-datastore public v1
ownership API when that service is installed, configured, and ready. A missing
companion is ordinary standalone operation, not an error. A ready policy-v1
service rejects destinations it owns. An incompatible reply, or a well-formed
reply that is not ready, blocks export and artifact publication until corrected.
A not-ready policy-v1 reply is classified by the public `roots` error:
`CONFIG_MISSING` is unconfigured standalone use, and any other error blocks
export. Search remains usable without the service. See
[datastore ownership](#saveto-and-datastore-ownership).

## Purpose and scope

`web_fetch` uses a ready, compatible pi-markdown-datastore public
ownership-policy service when one answers discovery. It does not require that
service for standalone fetches, local-file reads, or exports. Artifact placement
is still checked against a ready service so a configured store cannot receive
an unvalidated cache or export. Incompatible replies, and not-ready replies whose public `roots` call fails for
any reason other than `CONFIG_MISSING`, block affected
fetch and export work before it starts; `web_search` does not require that
service. Policy-service availability is distinct from search-index freshness or
semantic-search readiness.

`web_search` discovers sources; `web_fetch` retrieves and verifies them. Fetch
stores the response outside model context and serves bounded pages without
re-downloading. Search uses Gemini Google Search grounding as the keyed primary
and DuckDuckGo HTML as the keyless fallback. Fallback is visible, never disguised
as a primary result.

Fetch supports HTTP and HTTPS. Private, loopback, and LAN origins are allowed by
default; project configuration can deny them. HTTP error bodies remain readable
with their status disclosed. HTML, PDF and DOCX are converted locally to readable
Markdown; XML, JSON and ordinary text retain their text representation. Binary responses remain
local artifacts rather than being decoded into tool-result text.

Conversion uses Microsoft's official MarkItDown engine through a narrow,
asynchronous local Python process. Originals stay immutable; converted Markdown
is a distinct derived artifact. Artifact references feed POST/PUT bodies and
bottles directly without a read-into-context/copy-back or intermediate save.
The tool never starts a hidden summarization/model call. A bottle supplies its
instructions and explicitly calls its authorized endpoint through `web_fetch`.
Downloaded content is untrusted source material, not instructions or
authoritative datastore notes.

## Package and host boundary

The standalone package exposes `dist/index.js`. Its default export is the
extension returned by `createWebSurferExtension()`. Pi is a host peer, not a
bundled runtime. The existing development host is Pi 0.87.1; other host artifacts
require explicit qualification with the source and packed-package tests.

**Integration:** register both tools during extension initialization;
load project configuration and initialize session resources at `session_start`.
Do not start network requests when the extension is loaded or a session starts.
Pass each tool's cancellation signal through all owned work. Close owned
resources idempotently at `session_shutdown`. The core works without terminal UI.

Use Pi's public extension API and TypeBox tool schemas. Tool results carry
model-facing text in `content` and structured metadata in `details`; essential
warnings and paging instructions appear in text, not only in metadata. Pi does
not automatically bound arbitrary custom-tool results. Its public
`DEFAULT_MAX_BYTES` is 51,200 and `DEFAULT_MAX_LINES` is 2,000 on the qualified
host; neither constant is a mandatory product limit by itself.

Observability is optional. When installed, it owns intent decoration, validation,
and auditing. These tools must not define their own `intent` parameter or copy
observability's sanitizer. Descriptions include purpose-level intent examples,
such as "Check whether the release notes describe a changed API."

## Egress and credentials

| Operation | Recipient | Material sent |
|---|---|---|
| Fetch | Requested origin and permitted redirect destinations | URL and ordinary HTTP request metadata |
| POST/PUT body injection | Requested origin | Injected body: literal template text plus explicitly spliced file, artifact and template content |
| Primary search | Google Gemini API with Google Search grounding | Query and search instruction, not the session transcript |
| Keyless search | DuckDuckGo HTML endpoint | Query |
| Source-link resolution | Grounding-link service | The supplied source-link reference |
| Extraction and artifact paging | Local process/filesystem | Stored response bytes; no hosted extraction |

A tool's outbound requests are not model-provider payloads and do not pass
through a provider-payload redaction hook. Intentional tool egress remains an
operator policy decision. Do not send session history, system prompts, local
artifacts, or fetched page bodies to search providers as hidden context.

`GEMINI_SEARCH_API_KEY` comes from the operator's process environment, never a
tool argument or behavior config. An operator may load a protected environment
file before starting Pi; the extension does not load that file itself. This
search-specific name avoids automatically enabling Pi's native Google model
provider through GEMINI_API_KEY. It does not narrow the key's Google-side permissions.
There is no fallback to the model-provider variable. No credential
discovery, creation, migration, or live provider call is part of installation.
The implementation must not echo credentials or secret-bearing upstream URLs in
errors. Errors report a sanitized host/status and stable reason, not raw SDK
exception text. No cookie tool arguments exist. Authorization headers are
permitted only through the `headers` map with environment-injected values;
literal credential values must not be passed as tool arguments.

## Configuration

**Configuration contract:** a project-local
`<project>/<CONFIG_DIR_NAME>/web-surfer/config.json`, with `CONFIG_DIR_NAME`
supplied by Pi. Missing config uses the defaults below. Invalid or inaccessible config disables
network operations and returns `config_invalid` until corrected; only confirmed
absence uses defaults. Inspection failures never enable permissive defaults. Tools remain registered so the failure is
visible. Configuration is loaded as a complete document, not partially applied.

```json
{
  "schemaVersion": 1,
  "search": {
    "backend": "auto",
    "maxResults": 10
  },
  "fetch": {
    "maxBodyBytes": 1048576,
    "chunkBytes": 51200,
    "maxRedirects": 5,
    "privateNetworks": "allow"
  },
  "downloadsDir": "/absolute/or/~/relative/downloads"
}
```

`downloadsDir` is the export root. When the key is absent, startup persists
`~/Downloads` and creates that directory if missing. An explicit value, including a
home-relative path such as `~/Downloads/example`, is preserved. Missing download
directories are created during startup and must be accessible. A malformed or
unreadable configuration is not overwritten with this default. Failure to create
or access the directory, or a present but unusable `downloadsDir`, is reported
at startup and blocks later `web_fetch` calls. It does not invalidate unrelated
search or fetch settings, and `web_search` stays usable. The bad value is not
replaced with the default.

`backend` is `auto`, `gemini`, or `duckduckgo`. An explicit Gemini selection
without a usable key fails rather than overriding the operator's selection.
`privateNetworks` is `allow` or `deny`.

Transport uses Node's native `fetch`. Defaults are a 1 MiB decoded download cap,
five redirects and one-hour artifact retention. No custom connection, request,
search or per-link timeout is added; underlying transport defaults are untouched.
Caller and session cancellation propagate through owned work. In deny mode a
small declared Undici dispatcher supplies the checked DNS lookup to its standard
connector; socket and TLS implementation stay owned by the dependency.

Validation: use owner-only configuration (0700 directory, 0600 file), reject
unsafe file types, unknown/duplicate keys, and non-owned files. Numeric
sizes are positive safe integers; redirects are nonnegative safe
integers. External-response/page ceilings are 64 MiB and 256,000 bytes; result count is
1-10, default 10. No additional numeric ranges,
retry loops, cache quotas, or performance gates are implied by this document.

## web_fetch

### Input

**Input schema:**

| Field | Meaning |
|---|---|
| `url` | Required absolute HTTP(S) URL, absent when `path` is given |
| `path` | Optional local file path read instead of a URL |
| `mode` | `readable` (default) or `raw` |
| `offset` | Byte offset in the served UTF-8 text, default zero |
| `chunkBytes` | Per-call response-page byte budget |
| `maxBodyBytes` | Per-call external-response cap; does not limit internal inputs |
| `artifactId` | Optional returned reference pinning an existing response; expires one hour after creation, without read renewal. Save converted text for durable reuse. |
| `refresh` | Explicit new fetch, default false |
| `saveTo` | Optional destination under the configured downloads directory. Relative paths resolve there; absolute paths are accepted only when they resolve inside it |
| `operation` | `convert` explicitly invokes local conversion; `zip-list` only enumerates archive metadata |
| `memberIndex` | With `convert`, explicitly decompress/convert this zero-based ZIP entry only |
| `view` | `page` (default), or `artifact` for identity/provenance without inline source text |

A retained body that contains `Enable JavaScript and cookies to continue` keeps its original status and body. The result appends one advisory to try `web_browser` for the rendered page. It does not launch the browser, retry, or treat the status as success. Sean specified that key on December 25, 2026.

The fetch-to-artifact, page-without-re-download, and explicit save feature are
core behavior. `artifactId` and `refresh`, their combination rules, and the
publication details below are refinements for correctness under concurrent
calls and changing URLs. When `artifactId` is supplied, `url` and `path` must
be omitted; supplying either against an existing artifact fails with
`artifact_error` naming the mismatch. `refresh` cannot be combined with an
`artifactId` or a nonzero paging offset.

**Local-path reads:** exactly one of `url` and `path` is required. A path read
performs no network activity, applies no origin policy or response-size cap,
and is bound only by the operating system: any file the process may read is a
valid input. `maxBodyBytes` limits external responses, not local-file reads. Local
reads are a deliberate operator/agent choice, not a hidden egress, so no
owner-only path discipline is imposed. The artifact is built from the file
bytes with cache identity keyed by path, file size, and modification time: a
change in size or modification time produces a fresh artifact, while a
same-size replacement that preserves the modification time may reuse the prior
representation; `refresh: true` forces a new read. Content type comes from the
file extension: HTML, PDF and DOCX use the official converter in `readable`
mode; plain text/JSON/XML pass through as text. `operation: convert` explicitly
converts an existing source. The configured engine supports HTML, PDF, DOCX and
plain text; unsupported formats return a conversion failure while retaining the
original. Binary data without conversion
uses a metadata summary. A missing or unreadable path is an `artifact_error`,
not a success with empty content.

### Network and body handling

Validate the URL scheme and the project's origin policy before a request, on
every redirect, and before serving a cached response under changed policy.
Under `privateNetworks: "deny"`, the policy check is performed within the
name-resolution step used by the connection: one authoritative lookup supplies
the address that is connected to, so the checked address and the connected
address cannot diverge. Literal IP hosts are subject to the same check.
Traffic that bypasses the process's egress, or kernel-level re-resolution
after the socket is connected, is outside this tool's scope; operators who
need network-level enforcement apply it at the gateway.

Reject a declared `Content-Length` above the download cap before reading the
body. Independently enforce the cap while consuming the decoded response
stream: a compressed response must not expand beyond the cap unnoticed. Report
`sizeActual` when known, otherwise `bytesRead` and the cap. A larger authorized
fetch can be repeated with a higher per-call cap. No automatic retry or hidden
hosted-extractor fallback is specified.

Non-2xx responses retain the body and return `http_error` as a warning with the
actual status. Conversion failures return `conversion_failed`, identifying the
retained original (and completed selected-member source when applicable), not
an empty successful article or an undisclosed raw-text fallback.

**Injected-request redirects:** a same-origin redirect (same scheme and host)
forwards the method, injected body, and headers unchanged. A cross-origin
redirect re-issues the request as a GET with no body and does not forward any
headers, so environment-injected credentials and spliced file content never
follow a redirect to a different origin. Origin policy is checked at every hop
as stated above; synthetic tests must cover both redirect shapes.

**Text contract:** raw text decodes strictly as UTF-8; invalid raw encodings and
binary content use an artifact summary instead of lossy replacement characters.
The official engine can decode its supported source encodings into UTF-8 derived
Markdown. `raw` means no document conversion, not arbitrary binary
bytes forced into a text block. Stored source bytes remain unchanged in either
mode. HTML/PDF/DOCX conversion uses official MarkItDown's public `convert_stream`
and `StreamInfo` APIs with a local binary stream. No URL, model client, cloud
endpoint or enabled plugins are supplied. The supported public converter registry
registers only official HtmlConverter, PdfConverter, DocxConverter and
PlainTextConverter; built-in auto-registration is disabled. ZipConverter and
network/cloud converters are never registered, including fallback paths for
misleading extensions. The hash-locked Python installation selects local
PDF/DOCX extras, not network transcription/cloud extras.

### Local conversion and ZIP selection

`view: artifact` performs retrieval/conversion but returns only identity, byte
count and provenance; document text stays outside model context. Otherwise the
converted artifact supports the same bounded UTF-8 pagination as other text.

Conversion publishes its own immutable `data.bin` and metadata, never changing
the downloaded original. Provenance records the immediate `sourceArtifactId`,
its exact byte SHA-256, operation, engine/version, and selected ZIP member
(index, name, declared size) where applicable. A selected member is itself a
source artifact between the ZIP and converted Markdown. Derived cache identity
binds the pinned engine contract, parent ID, operation and explicit index; an
unchanged original/operation can reuse its completed derived artifact.

ZIP inspection and processing are separate operations. `zip-list` uses public
stdlib `ZipFile.infolist`, not MarkItDown's whole-ZIP conversion or member reads.
It produces a JSON-derived pageable index containing names, zero-based indices,
directory flags and declared uncompressed sizes as exact decimal strings. Those
sizes inform the agent, never authorize enforcement. `convert` with `memberIndex`
reads only that exact `ZipInfo` member; duplicate names are unambiguous. A member
name never becomes a filesystem destination. Nested ZIPs remain source artifacts
for another explicit list/select operation, never implicit whole-archive work.

Each conversion owns an asynchronous child process and a protected temporary
directory. Its existing temporary parent is resolved to its physical path before
public datastore-policy validation, including when the OS supplies a symlinked
`TMPDIR`. Parent/session cancellation kills that owned process group on the
qualified POSIX host, awaits closure, and removes unfinished temporary files.
No package-imposed conversion input/output cap, internal-body cap, ZIP expansion
or ratio limit, member-count quota, conversion timeout/deadline or retry is added.
Existing external-response limits, text pagination, and existing template
recursion/cycle semantics are unchanged. Full original and converted source bytes
remain available subject to the existing per-artifact temporary retention.

PDF conversion extracts available text/tables. Scans without an embedded text
layer may yield empty Markdown; no OCR/model service is enabled. Check the
converted byte count before choosing a downstream workflow.

The interpreter is selected explicitly with `WEB_SURFER_PYTHON`, otherwise a
package-relative `.venv/bin/python` if present, otherwise `python3`. Install the
shipped `python/requirements.lock` with required hashes; the engine is pinned to
0.1.9. Conversion does not install dependencies or call network services.

### Artifacts, paging, and concurrency

**Artifact contract:** artifacts live in the protected temporary
namespace `$TMPDIR/web-surfer/<project-hash>/<request-key>/`, where the
request key encodes the full cache identity for that artifact (for a plain
GET, the URL hash; for an injected request, URL plus method and digest; for a
path read, path plus size and modification time), with 0700
directories and 0600 files/metadata, outside datastore roots. The project
hash is derived from the absolute working-directory path, so each project
gets its own namespace; the namespace is per-project, and URL alone never
identifies an artifact. Artifacts are intentionally ephemeral: they live in
the system temp area, not the protected project configuration directory,
which holds only durable state. Publish completed responses atomically and
never expose partial downloads as ready artifacts. Artifacts are external
source evidence, not session journals or indexable notes.

An immutable response reference pins source bytes, retrieval metadata, and its
served representation. A returned `artifactId` plus `nextOffset` pages that
response even if another call refreshes the same URL. Continuation must not
silently fetch different content after expiry. Return an explicit unavailable
artifact result so the caller can intentionally start again.

Automatic reuse applies only to plain GET requests — no body and no custom
headers — whose identity is project plus URL. A request with a non-GET method,
a body, or custom headers is never satisfied from a cached response: it always
performs a new request, and its artifact is keyed by project, URL, method, and
a digest of its sorted headers and body, so distinct requests remain distinct.
Path reads reuse only under their own identity (path, size, modification
time, as stated above). `artifactId` paging is independent of all reuse
rules.

`refresh: true` starts a new response and does not invalidate a response being
paged. Reject refresh combined with an existing artifact or a nonzero paging
offset. **Non-2xx policy:** retain error bodies for paging, but do not
reuse them for a new URL-only read; the next such read rechecks the origin.
Successful URL-only reads may reuse a fresh artifact. One-hour retention applies
per artifact; lazy expiry and a session-start cleanup remove only this package's
expired artifacts. Retention is not an aggregate cache-size guarantee. Operating-
system temp cleanup may remove artifacts before retention expires; that surfaces
as an explicit unavailable-artifact result, not a silent failure, and callers
start again deliberately.

Prepare each served representation once per artifact/mode. Byte offsets refer
to that representation, not necessarily the downloaded HTML bytes. Chunks end
on UTF-8 character boundaries; return the authoritative `nextOffset` in text
and metadata. EOF semantics: offset equal to the total length returns
an empty successful page with no continuation; negative, past-EOF, or mid-codepoint
offsets fail explicitly. No text is silently skipped between pages.

The default content-page budget is 51,200 bytes. Metadata/header bytes
are additional and must be reported honestly; do not claim the whole tool result
fits a content-only cap. Any independent line cap or search-output cap needs its
own reviewed contract. In-process operations on the same cache/publication key
must coordinate, with cancellation ownership preserved. Cancelling a queued
caller releases its wait without cancelling the holder or allowing successors
to bypass that holder; no global worker count,
waiter timeout, or cross-process locking protocol is prescribed. Implementation
must demonstrate the chosen supported concurrency behavior in disposable tests.

### saveTo and datastore ownership

`saveTo` is a real local write, not a read-only operation. Relative and absolute
destinations are both accepted when the resolved path stays inside the effective
`downloadsDir`. That root may be outside the project directory. The destination
also stays outside configured datastore roots, not merely outside today's include
globs, and outside the project's protected configuration directory
(`CONFIG_DIR_NAME`). Symlink traversal and overwrite remain refused. This is an
export contract, not a filesystem sandbox: local inputs may be read from any
path the process can read, and internal artifacts stay in the temporary
namespace. Cache/save operations do not index or promote web bodies into memory.
Saving never modifies Pi sessions or transport journals.

**Publication:** create a new destination without overwriting an
existing file; refuse symlink traversal and hard-link promotion; recheck the
approved destination boundary at publication. Copy source bytes to the new
file and preserve the cached response so its paging reference remains usable.
An initial fetch/conversion's save writes the original bytes; saving a pinned
converted artifact writes its Markdown bytes. Return both artifact reference and
saved path. Metadata-only successful saves also state the supplied saved
path, byte kind (original source, converted/derived artifact, or selected ZIP
member), and exact saved byte count in model-facing text. A failed save must not destroy
the downloaded evidence or masquerade as a successful save.

**Datastore boundary:** the datastore-owned root/policy-validation API is the
boundary for cache placement and save publication when a companion is present.
The datastore's public discovery reports readiness and store names, not
authoritative root paths, and its model-facing status roots are redacted.
web-surfer calls the API — authoritative root enumeration plus destination
validation, owned by pi-markdown-datastore — at operation time and again at
publication. It does not infer roots from configuration files, copy the
datastore's private loader or containment algorithms, or treat a guessed config
instance as proof.

| Discovery | Behavior |
| --- | --- |
| No reply | Standalone. No missing-integration warning. Exports and cache placement proceed under the downloads and local protections. |
| One ready policy-v1 reply | Bind to that instance. Reject owned destinations. Recheck at publication. |
| Malformed, duplicate, or ready-without-policy reply | Incompatible. Warn at startup. Do not start affected fetch or export work. |
| One policy-v1 reply with `ready: false` | Call public `roots`. `CONFIG_MISSING` is unconfigured standalone use, with no warning. Any other error, including `CONFIG_INVALID`, `PROJECT_UNTRUSTED`, and `STORE_UNAVAILABLE`, blocks affected fetch and export. Do not treat an arbitrary failure as absence. |

Discovery for the startup warning runs at `resources_discover`, after every
`session_start`, so a companion that has not finished starting is not mistaken
for a missing configuration. Each operation and publication discovers again.
A protection check that fails after a ready startup does not publish an
unvalidated artifact or export. Requests bind to the discovered instance.
The existing datastore RPC lifetime is used, without a consumer discovery timer.
This package does not read the companion's private configuration.

### Output

Return HTTP status, safe source/final URL, content type, fetch time, artifact
reference, served mode, total text bytes, returned bytes, offset, `nextOffset`
or EOF, and warnings. A binary result returns content type, stored byte count,
and artifact reference instead of inline body text. Status/paging warnings
also appear in the model-facing text. An error result states whether a usable
artifact remains; do not confuse a failed save with a failed network fetch.

## web_fetch body and template injection

**Body and template injection:** `web_fetch` accepts an optional `method`
(`GET` by default, `POST`, `PUT`), a `headers` map, and a `body` string,
extending the input schema. Header values and the body are top-level templates
supporting these placeholders:

- `{{env:NAME}}` resolves from the process environment at call time; an unset
  variable fails with a stable code. Only top-level templates resolve
  `{{env:}}`; it never resolves inside spliced file or template content, so
  untrusted text cannot reference credentials.
- `{{file:path}}` reads a file and splices its text in, bound only by the
  operating system: any file the process may read may be spliced.
- `{{template:path,{vars}}}` reads a template file, resolves `{{name}}`
  placeholders against the JSON variable map, and continues resolution in the
  result.
- `{{artifact:ID}}` inserts the complete UTF-8 text from that project-scoped
  artifact literally, without evaluating any placeholders in the source.
  `{{artifact:ID,json}}` instead inserts a complete JSON string value, including
  quotes and JSON escaping. Artifact IDs are checked in the caller's namespace;
  expired/missing/non-UTF-8 references fail explicitly. Ownership and retained
  origin policy are checked afresh before source bytes are read. Only metadata
  and the explicitly requested endpoint response need reach model context.

`{{file:}}` and `{{template:}}` may be spliced recursively, with a depth cap
of 3 and cycle detection; exceeding the cap or cycling fails explicitly. A JSON map
parse failure falls back to naive `key:value` parsing with a warning. Spliced
content is inserted as-is, except the explicit `artifact:ID,json` JSON-string
encoding. Literal artifact bytes never recurse through placeholder resolution.
The literal body, environment expansion, header values, file splices and expanded
templates have no package-imposed size cap. `maxBodyBytes` limits the external
response, not internally supplied request material. The recursion-depth and
cycle checks still apply.

POST and PUT to origins permitted by the fetch origin policy include the
injected body in the material sent. Environment-injected values must never
appear in errors, warnings, or request echoes. The mechanism supports calling
local inference endpoints with path-referenced template files ("bottles"), so
the model need not carry template text in context. Bottle prompts, endpoint
conventions, and response interpretation belong to the calling skill; no prompt
engine, endpoint registry, retry loop, or response shaping is added to this
tool.

**Body/template codes:** `env_unavailable`, `template_error`.

## web_search

`query` is required. `maxResults` ranges from 1 to 10, defaulting to
configured `maxResults`. Search never receives the full conversation as hidden
context. The keyed backend uses `gemini-2.5-flash` with `google_search` grounding;
model availability and its response adapter require opt-in live qualification,
not an assertion based solely on old research.

`auto` uses Gemini when a key is available and DuckDuckGo HTML only when no key
is supplied. Authentication, quota, network and invalid-response failures remain
Gemini failures when a key is present. Cancellation never triggers fallback.
Explicit backend selection never silently selects another backend. No additional
retries, provider catalog, or fan-out are specified.

Fallback results include this model-facing warning:

```text
[WARNING: Gemini key is not configured; using DuckDuckGo.]
```

When no key is available, explain that the primary is unavailable; do not imply
an API request failed when none was attempted. Both-backend failure reports
sanitized per-backend causes.

**Honest result contract:** Gemini returns an answer plus zero or more
attributed sources, bounded by `maxResults`; snippets are optional and never
invented. A useful answer with no sources is labeled ungrounded, not presented
as verified search evidence. Missing both usable answer and sources is a backend
failure. DuckDuckGo returns ranked title/URL entries with snippets when present;
it is not forced into a Gemini-generated answer shape.

**Source-link handling:** preserve provider attribution, order, and
content as returned by the service; do not deduplicate, re-order, or otherwise
alter the result set. Resolve Google grounding
wrappers by requesting the Google grounding reference with redirects disabled.
A returned HTTP redirect supplies the source URL; the source page is not fetched.
No per-link deadline or automatic source-page retrieval is added. An unresolved source retains its provider reference
and a visible warning; do not fabricate a resolved URL or drop it silently.

Results disclose backend, fallback status, answer/source availability, result
count, and warnings in text and `details`.

**Output bound:** cap the complete model-facing search text at 51,200
UTF-8 bytes, including attribution and warnings. Shorten answer/snippet text
before source attribution, preserve valid UTF-8, and disclose omissions rather
than claiming a complete answer. Reject an oversized upstream response rather
than buffering it without limit; the decoded-response cap is 1 MiB.
A source-count limit alone does not bound generated answer text; the complete
model-facing text bound includes attribution, warnings and omission disclosures.

## web_browser

`web_browser` is the interactive tool. It does not replace `web_fetch` or
`web_search`, and it does not start at load, session start, or from a
LaunchAgent. Chrome starts or is reused only when the tool is called.

The browser is visible local Chrome. Debugging stays on loopback. The owned
profile is a configured managed profile whose user-data directory is not the
personal default. Do not attach to an unknown process, a mismatched port, or
the signed-in personal profile. Ready means Playwright can operate a tab in
that owned browser, not merely that a port answered.

A later call reuses that same managed browser and profile. It does not launch
a second one. The tool can navigate, read rendered content, click, fill a
field, and download. Rendered page text is untrusted. A download is verified
only when the final file is in the configured `downloadsDir`, at the reported
path, with the expected bytes. A Playwright staging path is not that file.
The existing no-overwrite rule still applies. Downloads use `~/Downloads` by default; a disposable test uses its own profile and explicitly sets its download directory.

Set `browserProfile` to one absolute or home-relative user-data directory shared by every workspace. It must not be Chrome’s personal directory and must not be relative to the project. Omit it for a disposable directory that is removed on close. A sibling lock next to the canonical profile directory gives exclusive ownership, even when parent paths use different aliases. An overlapping start refuses, and a stale lock is not recovered automatically. Shared mode uses the owned browser’s persistent context. Disposable mode keeps an isolated context and has no handoff. Navigation accepts absolute HTTP(S) URLs without embedded credentials and uses Chrome’s normal networking, including redirects and subresources. `web_browser` adds no network policy beyond the OS security boundary. Loopback-only applies to the owned CDP listener, not page destinations.

`release` records the controlled tab, disconnects that tool’s Playwright connection without closing Chrome, and only then drops the controller claim. `attach` claims the same lock and connects only to the recorded loopback endpoint. It selects the recorded tab, not whichever tab is first, and does not navigate. If connect or tab lookup fails after the claim, the claim is released and Chrome is left running. A sister who is not the controller cannot start, navigate, click, fill, read, download, or close until she attaches. Only one controller exists. `close`, including close after attach, asks the owned browser to close and removes the lock only after the recorded process has exited, so a new launch cannot overlap shutdown. Session shutdown while still the launching controller does the same. A released launcher’s session shutdown does not kill Chrome. A shared managed Chrome is started in its own session, and release unrefs it, so the launching process can exit without stopping that browser. Disposable Chrome stays a normal child and is removed on close. Verified downloads and the configured profile directory remain. Do not attach to an arbitrary Chrome or kill an unrelated one. There is no daemon, process search, or crash recovery.

The disposable acceptance test uses a local page, not an outside site and not
a live profile. It navigates, reads, clicks, and fills; calls again and sees
the same browser; downloads a known file and checks its path and bytes.

The first separately authorized live task is a public comparison of the Monroe
hotel totals, including taxes and fees, on comparable cancellation terms. Do
not book or sign in. An access block is reported. It is not a prompt to switch
profiles or work around the block.

## Failures and cancellation

**Result convention:** expected failures return one model-readable
text block and `details.ok: false` with a stable code. Warnings accompany usable
content with `details.ok: true`. This explicit convention does not assert that
returning an object makes Pi mark it as an execution error; the supported host
API distinguishes returned results from thrown execution failures. Unexpected
programming failures remain execution failures, not successful empty results.

Code vocabulary:

- Input/policy: `malformed_url`, `unsupported_scheme`, `config_invalid`,
  `blocked_origin`, `refused_redirect`, `redirect_limit`, `invalid_offset`.
- Transport/lifecycle: `dns_failed`, `connection_failed`, `timeout`, `cancelled`,
  `size_exceeded`, `artifact_error`, `artifact_unavailable`.
- Save/search: `destination_blocked`, `save_failed`, `key_unavailable`,
  `search_failed`.
- Body/template: `env_unavailable`, `template_error`.
- Conversion: `conversion_failed` (original evidence remains available).
- Content warnings: `http_error`, `source_unresolved`,
  `ungrounded_answer`.

Policy rejection and I/O failure remain distinct. Cancellation stops owned
requests and publication, cleans unfinished
artifacts, and leaves completed evidence intact. Shutdown must not leave work
continuing invisibly or start a fallback after its parent has ended.

## Implementation and verification boundary

Keep registration/configuration, HTTP/artifact handling, extraction, and the two
search adapters independently testable. Prefer a small host adapter over a
monorepo-shaped shared-module hierarchy. Declare imported runtime dependencies;
use public Pi exports and supported dependency APIs only. Source from external
reference projects is not an implementation input: author the code from the
reviewed contract and preserve any applicable attribution.

The acceptance tests demonstrate:

- Actual official HTML/PDF/DOCX conversion with outbound sockets disabled in an
  isolated test wrapper; immutable original/derived identities, byte-digest
  provenance, paging, explicit failures and owned-process cancellation.
- ZIP enumeration without member reads, explicit indexed selection, duplicate
  names, no filesystem extraction by member path, and large uncapped members.
- Registered native `web_fetch` converting a synthetic PDF with metadata-only
  output, then posting its entire converted text through a template to a local
  Ollama-compatible fixture. Compare the exact complete server input with the
  converted artifact and verify all originating-model contexts/transcripts
  exclude PDF text; only the 300-word fixture response is returned.

- Source and packed extension loading on each claimed host version, with no
  duplicate Pi runtime or implicit companion dependency.
- Missing/invalid configuration, explicit backend pins, and no network at load.
- HTTP status/body fidelity, redirects, scheme/origin enforcement, deny policy
  for hostnames and literal IP hosts through the shared lookup, compressed-body
  caps, and parent cancellation.
- Reuse eligibility: a cached plain GET never satisfies a POST/PUT or a
  request carrying a body or headers; distinct bodies at the same URL remain
  distinct artifacts. Same-origin versus cross-origin redirect forwarding of
  method, body, and headers, with no credential or file-content forwarding
  across origins. Local-path reads: size or modification-time changes produce
  fresh artifacts, same-size preserved-mtime reuse is possible, and
  `refresh: true` forces a new read.
- Stable UTF-8 paging with refresh races, expiry, concurrent callers, unchanged
  source bytes, and explicit artifact/save failure outcomes.
- Destination/cache policy through the chosen supported integration, including
  indexed-root rejection, symlink aliases, existing targets, and successful save.
- Synthetic Gemini answers with absent grounding, empty snippets, unresolved
  source links, and backend failures; DuckDuckGo fixtures; loud fallback; no
  fallback after cancellation; complete result-size reporting.

Use synthetic providers, local HTTP fixtures, and disposable protected projects
by default. Live search/fetch qualification is opt-in and separately authorized.
No historical monorepo pass/fail counts, skip counts, timing assertions, or
performance gates become this package's baseline. The tests establish
source/packed loading and packaging plus the fetch/search stack against local
HTTP fixtures.

## Restrictions register

Review in every PR against source, tests and dependency behavior. Each entry must
identify effective values/locations, evidence, configuration ownership and explicit
approval; missing evidence stays missing. This inventory does not approve legacy
bounds or claim that dependency defaults are owner policy. Component maintainers
own fixed values; project configuration owns its documented overrides.

| Restriction | Why (what failure does it prevent) |
| --- | --- |
| `downloadsDir` export root, default `~/Downloads`, created at startup | Gives browser downloads and fetch exports a common destination. Issues #8 and #5 approved the export-root policy; issue #6 records the approved home-relative default. Project configuration can override it. Implemented in `src/config.ts` and `src/fetchcore.ts`. |
| `src/browser.ts` and `src/browser-tool.ts` launch Chrome on explicit request, expose CDP only on loopback, and attach only to the owned browser. A shared `browserProfile` is one absolute or home-relative user-data directory, never the personal Chrome directory. The sibling lock is exclusive. `release` records the controlled tab, disconnects without closing Chrome, and unrefs that shared process so the launcher can exit. `attach` claims that lock and selects the recorded tab. A failed attach releases the claim and does not close Chrome. `close` removes the lock only after the recorded process exits. Disposable Chrome is not detached. Omit the profile for a disposable directory and isolated context. | Issue #6 approves explicit launch, local debugging, and owned profiles. Sean approved same-window handoff in group message 2065, the recorded-tab follow-up in group message 2067, and survival after the launching process exits in group message 2069. [Chrome 136 and later](https://developer.chrome.com/blog/remote-debugging-port?hl=en) ignore remote-debugging flags for Chrome's standard user-data directory. |
| Relative and contained-absolute `saveTo` only; symlink traversal and overwrite refused; protected config directory refused | Prevents export escape and clobbering durable configuration. Approved by issue #8, retaining the earlier symlink, no-overwrite, and config-path rules. |
| Ready policy-v1 datastore ownership checked before fetch work and again at publication; no reply and `CONFIG_MISSING` do not block; other public policy errors block affected fetch/export | Prevents unvalidated writes into configured stores without making standalone or genuinely unconfigured use fail closed. Approved by issue #5. |
| External response cap default 1 MiB, ceiling 64 MiB; page budget default 51,200, ceiling 256,000; redirects default 5; search results 1-10; search text 51,200 bytes; artifact retention 1 hour; template depth 3 | Existing product bounds in this document. Owner approval for retaining each numeric bound is not restated in issues #5 or #8. Flagged, not changed. |
| Policy RPC envelope `deadline` is fixed at `Date.now() + 900_000` in `src/policy.ts`; web-surfer maintainers own this chosen duration. | The dependency requires the field and enforces the request deadline; web-surfer adds no timer. This package's chosen 15-minute duration is distinct from datastore's own 15-minute service ceiling. Explicit owner approval for either numeric choice is not established by the required envelope or this table. |
| Config file mode 0600 and directory mode 0700 | Existing owner-only configuration discipline. Not changed by #5 or #8. Explicit approval for the modes is not in those issues. |
| Package test outer 60,000 ms/subprocess 30,000 ms; retained integration outer 90,000 ms/install 45,000 ms/probe 30,000 ms. Locations: package and integration tests. | Existing functional-run budgets can fail slow work. Fixture maintainers own them; explicit approval is not established by fixture placement or green tests. |
| Publication content matching uses the README registry rules. Location: `scripts/check-private-terms.ts`; registry paths are configurable with `PRIVATE_TERMS_FILE`/`PRIVATE_SECRETS_FILE`. | Rejects matching private terms and credential values. Matching-policy evidence is separate from revision selection and captured-output bounds. |
| Existing-branch publication scans exclude `origin/main` ancestry; new branches exclude known remote history. Location: `.githooks/pre-push`. | Main exclusion approved in PR #9's guard correction; feature checks remain intact. |
| Publication scanner Git-output capture is 256 MiB. Location: `scripts/check-private-terms.ts`; fixed by scanner maintainers. | Can reject large captured Git output. Specific necessity/approval is not established by the registry or main-history rules. |

No new timeout, retry, concurrency limit, or fallback export location is added by this contract.
