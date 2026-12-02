# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`simman run --persona <file>`** takes the browser's device and, when the file names one,
  its storage state from a persona file (schema 1, the file `simman judge --persona` reads,
  with the same checks). The order for both is: an explicit flag, then the persona, then the
  config file, then `VIEWPORT_W`/`VIEWPORT_H` (device only), then the 1280x800 default. A
  relative `storage_state` is read from the persona file's folder. A broken persona file exits
  2 before any browser starts. `resolveBrowserOptions` takes `persona`. In a judge prompt the
  persona stays a header only. `scenarios/example-persona.yaml` is an example for
  `scenarios/example.yaml`. See `docs/judge.md`.
- **A look step records each stop's scroll position** (`scroll`: `{ top, scrollHeight,
  clientHeight }` per stop) in its `look` entry on stdout.

- **A `look` act** stores one viewport-sized PNG per scroll stop:
  `do: { look: <name>, stops: [0, 0.5, 1] }` scrolls the document to
  `f × (scrollHeight − clientHeight)` for each stop `f`, settles, and writes
  `<--captures>/<name>/<index>.png` (named by the stop's index). The viewport size is never
  changed. With `rubric`, `persona`, `view` and `page_state` each image is also judged as
  `simman judge` judges it, and its report is written as `<index>.judge.json`. The step passes
  when its images are written: a score, an unscored cell or a judge error never changes a
  step's result, `flowPassed` or the exit code. A look that only stores needs no key. See
  `docs/overlay-schema.md`.
- **`simman run --color-scheme light|dark`** emulates that colour scheme in the browser
  context (`prefers-color-scheme`). `runActualFlow` takes `colorScheme`.

- **`simman judge`** scores stored screenshots (one subject image, or a `before=`/`after=`
  pair) against a rubric, as a persona, and writes a judge report (JSON, `schema: 1`):
  `simman judge <image>... --rubric <file> --persona <file> --view <id> --page-state <key>
  --context <json> --build-id <sha> [--asks N] [--report <file>]`. The rubric's
  applicability table picks the criteria; a criterion's `stops` and `needs` narrow them. A
  model reply must be strict JSON that matches the reply schema exactly, or it is retried
  (at most three times) and then has no score. Each cell gives every ask's score, the
  lower-middle median, the range and the number of valid asks; repeated major findings are
  counted apart. The rubric and persona schemas, the reply rules and the report are in
  `docs/judge.md`.
- **`askVision` takes a list of images and a response schema** (`opts.responseSchema`).
  Google and OpenAI get it as their structured-output mode; other providers do not.
  An HTTP error carries `status` and the provider's short `reason`.

- **Every provider call returns its text, token usage and model version.** `askVision` and
  each adapter resolve to `{ text, usage, model_version }`: `usage` is
  `{ input_tokens, output_tokens }` as the provider reported them (or `null`), and
  `model_version` is the model the provider says answered (or `null`). Grounding, verify and
  plan synthesis read `text`. See `docs/providers.md`.
- **The run report carries the run's total usage** (`usage: { calls, input_tokens,
  output_tokens }`) when the run made a provider call. An evidence sink with a `usage(u)`
  method receives each call's usage.
- **A `judge` role** joins `grounding`, `verify` and `synth`, with its own provider, model,
  temperature and thinking. The run report names its model with the others; `simman run`
  calls it only for a `look` step that judges, and asks for its key only then.
  `runActualFlow` accepts a `judge` block.

- **`simman run --report <file>`** writes a run report (JSON, `schema: 1`) built from a
  fixed list of fields, and each step's viewport-sized screenshot to
  `<file>.steps/NN.png`. Each step also records its page origin, console messages, page
  errors, failed requests, blocked requests and timing. stdout is unchanged. See
  `docs/overlay-schema.md`.
- **`--build-id <id>`** is stored in the run report as `simman_sha`.
- **`--skip-verify`** (opt-in) runs native steps without a vision verify call; `vision`
  steps are still verified. With it, a scenario with no `vision` step needs no API key.
- **`capture` takes `viewport: true`** for a PNG of the visible viewport, leaving the
  viewport size unchanged. Without it a capture is full-page, as before.
- `runActualFlow` takes `skipVerify`, `evidence` (a per-step sink) and `idleTimeoutMs`
  (a bound on each network-idle wait; Playwright's 30 s by default).

- **Method rules for `--block`.** A rule may name methods, in any case:
  `POST /api/orders` aborts only a POST to a matching URL; `!GET, HEAD /api/`
  aborts every method except those. A pattern with no space matches every
  method, as before; a rule with a space that is not a method rule is an error.
- **`--read-only`** on `simman run` and `simman synthesize` (or `readOnly: true`
  in the config) aborts every request whose method is not GET, HEAD or OPTIONS.
  Routing is installed even with no `--block` pattern, blocked writes are listed
  in the report's `blocked` array and cannot satisfy a truth, and the replay
  command that `simman synthesize` prints carries the flag.
- **`--allow-origin <origin>`** (repeatable, or `allowOrigin` in the config)
  aborts requests to an origin that is not listed, closes a popup or new tab
  that opens on another origin, and switches speculation rules off. An empty
  `allowOrigin` and a host with `*` are config errors.
- **A browser-level backstop** applies the block, read-only and allowlist rules
  to every request of every page, popup, iframe and worker of the browser SimMan
  runs, including beacons sent while a page goes away and redirect hops;
  WebSocket routing applies them to the sockets pages open (a socket counts as
  method `WEBSOCKET`). Sockets opened by workers are outside. README "Request
  blocking" lists what is covered.
- The report lists at most 500 blocked requests and counts the rest in
  `blockedDropped`.

- **Per-role `temperature` and `thinking`** in the config file. `thinking` takes each
  provider's own form: a token budget or a level for Google, a token budget (0 = off)
  for Anthropic, a level (`reasoning_effort`) for OpenAI. A value of the wrong form or
  out of range (temperature 0 to 1 for Anthropic and 0 to 2 for the others; a thinking
  budget up to 131072, and for Anthropic at least 1024 and below `maxTokens`) is a
  config error before any call.
- **Per-role `maxTokens`** in the config file (a whole number from 1 to 131072). It was
  documented as a role setting but never read.
- `simman doctor` checks every hosted key variable (`GEMINI_API_KEY`, `GOOGLE_API_KEY`,
  `GOOGLE_GENERATIVE_AI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) and reports
  which are set, by name only. A key for OpenAI or Anthropic alone now passes.

### Changed

- **A look's folder must stay the folder that was checked.** It must be a folder owned by
  the user running SimMan that group and others cannot write. After each file is opened,
  SimMan checks that it is in that folder and that the folder has the same device and inode;
  a folder swapped during the look (for a link or another folder) fails the step and the new,
  empty file is removed.
- **`settle` is bounded outside the page** (10 s by default; `settle(page, limitMs)`), so a page
  that stops its own frames or clock cannot hang a capture or a look.

- **Each hosted provider has its own default model.** `--provider anthropic` now asks
  for `claude-sonnet-4-6` and `--provider openai` for `gpt-4o`; previously every hosted
  provider was asked for `gemini-2.5-flash`. With no `--provider` the default is still
  `gemini-2.5-flash`. The engine's Google default is now `gemini-2.5-flash` too (was
  `gemini-2.0-flash`), so the CLI and the engine share one table.
- **Temperature is no longer sent unless set.** Every adapter used to send
  `temperature: 0`; now a request carries a temperature only when the role sets one.
  Set `temperature: 0` on a role to keep the old behaviour.
- The default output-token limit of every adapter is 2048 (was 300), so an answer is
  not cut short.
- Role settings (`maxTokens`, `thinkingBudget`, `temperature`, `thinking`) now reach
  the request in `simman run`; before, the engine's role resolver dropped them, so the
  CLI's Gemini defaults (2048 tokens, thinking budget 0) were never sent.
- Hosted OpenAI requests use `max_completion_tokens` (local servers keep `max_tokens`).
- An HTTP error from a provider reads `<provider> HTTP <status> (<reason>)`, with the
  provider's short error code or type as the reason. The response body is no longer
  included in the message, and a reason that shares any 8-character run with the key
  (in any letter case) is dropped.
- A successful reply that is not JSON now reads `<provider> HTTP <status> (invalid JSON)`;
  the parse error used to quote the start of the body.

### Security

- `simman judge` treats screenshot text as untrusted: the reply must match the schema exactly
  (no extra field, no criterion that was not asked, no score off the scale), finding text and
  region are cut to 500 and 120 characters and lose every control, format, bidirectional and
  zero-width character, and only `size`, `scroll_stop` and `condition` of `--context` reach the
  prompt. A judge run makes at most `asks` x 4 requests, each with an output-token limit. The
  report is built field by field, and a test plants a stand-in key in every key variable and in
  the role config and finds it in no output, error or report file.
- Under `--allow-origin`, a script whose type is changed to `speculationrules` after it exists is
  set back to `text/plain` right after the write (attribute, attribute-node and attribute-map setters,
  `toggleAttribute`, the `type` setter and an attribute node's setters read the stored value after
  writing it), and at the next microtask for any other route, so an editor command on such a script
  cannot start a rule set.
- `simman judge` reads an image only when it is a regular file of at most 20 MB, opened without
  following a symbolic link or blocking, and under `--image-root` only inside that folder; the
  `--report` file is created before the first provider call. An HTTP error shows only a documented
  error type. Under `--image-root` the opened file must be the file that was checked inside the
  folder (same device and inode before and after the open; on Linux the descriptor's own path must
  be inside the folder too), so a folder swapped for a link during the read is refused.
- A provider error or a model reply that echoes a key no longer reaches a step's `why` or
  `actError`: every 8-character run of a key is replaced with `[REDACTED]`, the rule the
  HTTP error reason already used.
- Under `--allow-origin`, speculation rules are also made inert when they are exposed by
  splitting a script's text node, by changing any child of a script (text or element, through
  `replaceWith`, `before`, `after`, `insertAdjacentText`, `insertAdjacentHTML`, `outerText` or
  `outerHTML`), or by putting a script in place of the document element through the doctype;
  `document.write` / `document.writeln` refuse. No Chromium switch turns speculation rules off,
  so this stays a page script, and README lists exactly the routes it covers.
- `model_version` is kept only when it has a model name's shape and holds no piece of a key.
- Console text in the run report also loses every code point of Unicode category C (format,
  tag, private-use, unassigned and lone-surrogate code points), line and paragraph separators,
  variation selectors and fillers, and any query or fragment value or `user:password@` left
  after the URL pass. Request URLs in the report are cut to 2,048 characters.
- The reply `simman synthesize` keeps and prints as `last model output` has any piece of a key
  replaced.
- The browser SimMan launches (for `simman run` and `simman synthesize`) gets the
  environment without any provider key variable, or any other variable whose name ends
  in `_API_KEY`. `browserEnv()` is exported for callers that launch their own.
- The run report is built field by field; console messages and page errors are cut to
  500 characters, at most 50 per step, cleaned of control characters, and URLs in them
  are redacted like blocked requests. A test plants a stand-in key in the config file and
  in every key variable and finds it in no output.
- Under `--allow-origin`, speculation rules added through `replaceChildren`,
  `Range.insertNode`, `Range.surroundContents`, or as text added to an empty rules
  script are made inert too.
- Under `--read-only`, SimMan's own browser context blocks service workers.
- A config that gives a hosted provider (`google`, `openai`, `anthropic`) an `endpoint`
  is rejected: hosted providers always use their fixed https host, with the key in a
  request header only. A top-level `endpoint` is rejected unless some role uses a local
  provider. Tests assert the host, the empty query string and the header
  for each adapter.
- The redirect check of request blocking also applies to the cross-origin redirect
  of a CORS `fetch`, which Chromium reports as a new request with the same network
  id rather than as a redirect hop.
- When SimMan launches the browser, it closes the browser before the request policy
  would be removed, so pages no longer run without it while they shut down.

## [0.2.0] - 2026-07-16

### Added

- **`simman synthesize <url> "<goal>"`** — the autonomous loop, human-gated: the
  agent explores the page and compiles the goal into a test plan; an interactive
  approval gate (approve / edit in `$EDITOR` / reject) blocks execution until a
  human signs off; the approved plan is saved as plain scenario YAML and run.
  `--no-run` saves without executing; exit code 3 = rejected at gate.
- **User-defined truth signals** (object form): `{ kind: network, match, method? }`
  observes the app's own API calls; `{ kind: element_enabled, selector? | role?/name? }`
  checks real DOM enabled-state. Authoritative over the vision judge when declared.
  Legacy `posted` / `cta_enabled` string aliases still parse (deprecated).
- `--out <dir>` flag for where synthesized scenarios are saved.
- CLI validates `--coords` and `--provider` values at parse time.

### Changed

- Report footer now summarizes declared truth-signal outcomes (`truth n/m`)
  instead of the app-specific `posted=` field.
- 116 tests (from 99): truth-signal validation, network matcher, synthesized-plan
  YAML round-trip.

### Removed

- Legacy standalone CLI (`main()`) inside `engine/flow-runner.mjs` — superseded by
  `simman run` since 0.1.0.

## [0.1.1] - 2026-07-16

### Security

- Bumped Playwright to ^1.61.1 (past GHSA-7mvr-c777-76hp — browser binaries
  previously downloaded without SSL certificate verification).
- Gemini API key is now sent via the `x-goog-api-key` header instead of the URL
  query string, keeping it out of proxy and TLS-inspection logs.

### Changed

- `.env` / `.env.*` files are now gitignored.
- README documents the truth-signal alpha limitation (built-in `posted` /
  `cta_enabled` signals match the origin app's patterns; user-configurable
  signals are the top roadmap item).

## [0.1.0] - 2025-06-29

### Added

- **`simman run <scenario.yaml>`** — run an authored YAML scenario through a real
  Playwright browser with vision grounding (Gemini hosted or local MLX/Qwen).
- **`simman doctor`** — preflight check for providers, API keys, and Playwright browser
  installation; `--fix` flag auto-installs missing Chromium.
- Pluggable vision provider layer (`engine/providers.mjs`): `google` (Gemini),
  `openai`, `anthropic`, and `mlx` (local OpenAI-compatible server). Per-role
  overrides for grounding vs. verify.
- Flow-bindings overlay schema and validator (`engine/bindings.mjs`) with fail-fast
  error codes for mismatched or malformed overlays.
- Hybrid pass/fail report: DOM/network truth-signals are authoritative when declared;
  vision judge for steps without explicit truth signals.
- 99 unit tests covering engine, CLI, and gate modules — headless, no API key needed.
- `docs/overlay-schema.md` — canonical reference for the flow-bindings overlay format.
- `docs/providers.md` — provider configuration guide.
- `scenarios/example.yaml` — annotated example scenario.
- `simman.config.example.yaml` — reference configuration file.
