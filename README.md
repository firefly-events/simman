<p align="center">
  <img src="assets/logo.svg" alt="SimMan logo" width="120">
</p>

# SimMan

![CI](https://github.com/firefly-events/simman/actions/workflows/ci.yml/badge.svg)
[![npm](https://img.shields.io/npm/v/simman)](https://www.npmjs.com/package/simman)

**[Website](https://firefly-events.github.io/simman/)** · **[npm](https://www.npmjs.com/package/simman)**

**Simulated Manual** — selectorless, vision-grounded, real-cursor testing for web.

> **Status: alpha (0.x)** — APIs and scenario schema may change between minor releases.

Instead of CSS selectors, a multimodal model is the **eyes** and a real cursor is the
**hands**: screenshot → model grounds pixel coordinates → real click → model judges
"did the expected result happen," with DOM/network truth-signals authoritative when
declared. Catches pixel/visual failures that DOM-based tools can't see.

**Model-agnostic.** SimMan is not tied to one model. We've tested primarily with
**Google Gemini** (hosted) and **Qwen2.5-VL** (local via MLX), but any capable
multimodal model that can ground coordinates from an image should work — providers are
pluggable per role (grounding / verify / synth). Grounding is the demanding job; pick a
model strong at precise spatial localization.

> Web-first. Hosted **Google Gemini** by default (zero local setup) — or run fully
> local on Apple Silicon with MLX Qwen. A Firefly Events product.

SimMan applies the same Gemini visual-grounding that powers Google's own AI pointer —
to autonomous UI testing. (We use the Gemini API directly; not affiliated with Google.)

## What works today

- **`simman run <scenario.yaml>`** — authored YAML → real browser (Playwright) →
  vision grounding → hybrid pass/fail report
- **`simman synthesize <url> "<goal>"`** — describe a goal in plain language; the
  agent explores the page and proposes a test plan, you **approve / edit / reject**
  it at the gate, and the approved plan is saved as a plain scenario YAML and run.
  Agent proposes, human disposes.
- **`simman doctor`** — preflight providers and browser
- **`simman run --report <file>`** — a run report built from a fixed field list, with
  a screenshot, console messages, page errors, failed requests and timing per step
- User-defined **truth signals** — declare your app's own DOM/network ground truth
  per step (`kind: network` / `kind: element_enabled`); authoritative over the
  vision judge when declared
- Pluggable vision providers: hosted Gemini (zero-config default) or local MLX/Qwen
  (offline, Apple Silicon)

## Architecture — three layers

1. **`engine/`** — deterministic runner. Takes a **structured** scenario + overlay,
   drives the browser, vision-grounds, verifies, returns a hybrid pass/fail report.
   No LLM in the core; testable headless. _(hardened — covered by the full test suite)_
2. **`agent/`** — synthesis layer (LLM). Compiles intent into the engine's
   structured input: given a URL + a natural-language goal, explores the page,
   decomposes into steps, decides native-vs-vision, declares truth-signals.
3. **`gate/`** — approval gate. The synthesized test plan is rendered
   human-readable and **must be approved before any browser action runs**
   (approve / edit in `$EDITOR` / reject). Makes autonomous synthesis safe:
   agent proposes, human disposes.

`installer/` — local setup/doctor that makes the optional local stack (Playwright
browsers, `mlx-vlm`, Qwen2.5-VL weights, MLX sidecar) install cleanly. _(stub)_

## Prerequisites

Always:
- Node ≥ 20.19
- `npx playwright install chromium` (the browser SimMan drives)

Hosted (default — recommended for zero setup):
- `GEMINI_API_KEY` (or `GOOGLE_API_KEY`)

Local (optional — private/offline, Apple Silicon only):
- `pip install mlx-vlm` &nbsp;# vision-capable server — NOT `mlx-lm` (text-only)
- Qwen2.5-VL-7B-4bit weights (~5GB, pulled to the HF cache on first run)
- start the sidecar: `python -m engine.mlx_sidecar start` (serves on :8089)

## Quickstart

### Zero-install (npx)

```bash
export GEMINI_API_KEY=...
npx simman run scenario.yaml --base-url http://localhost:3100
npx simman doctor
```

### Global install

```bash
npm install -g simman

export GEMINI_API_KEY=...
simman run scenarios/example.yaml --base-url http://localhost:3100
simman run scenarios/example.yaml --json     # machine-readable RunReport
simman doctor                                 # preflight providers + browser

# Exit codes: 0 pass · 1 fail · 2 error
```

### From source / development

```bash
git clone https://github.com/firefly-events/simman.git
cd simman
npm install
npm link                                      # puts `simman` on PATH
npx playwright install chromium
export GEMINI_API_KEY=...
simman run scenarios/example.yaml --base-url http://localhost:3100
```

A scenario is one authored YAML — `id`, optional `baseUrl`, and `steps` of
`{ action, expected, do, truth? }`. See `scenarios/example.yaml` and
`docs/overlay-schema.md` for the compiled engine format.

### Device emulation

Use `--device WxH[@scale][,touch]` to run in a complete browser device context;
for example, `--device 390x844@3,touch`. The same value can be set as
`device` in the config file or in a persona (`--persona <file>`, see below). The
order is: the CLI flag, then the persona, then the config file, then
`VIEWPORT_W`/`VIEWPORT_H`, then the 1280x800 desktop default. Touch contexts use
touchscreen taps and grounded coordinates remain CSS pixels at any scale.

`simman run <scenario> --persona <file>` takes the device and, when the file names
one, the storage state from a persona file (the same file `simman judge --persona`
reads; see `docs/judge.md` and `scenarios/example-persona.yaml`).

### Signed-in browser state

Pass `--storage-state path/to/state.json`, or set `storageState` in the config
or `storage_state` in a persona, to load Playwright authentication state. The CLI
value replaces the persona's, which replaces the config value. SimMan validates the file before browser/model work and reports only its
path; cookies and local-storage tokens are never included in reports, captures,
plans, or errors.

### Run report

`simman run <scenario> --report run.json` writes a run report to `run.json` and each
step's viewport-sized screenshot to `run.json.steps/NN.png` (the folder mode 0700, the
files 0600; neither may exist before the run). stdout is unchanged. The report holds
only a fixed list of fields — the scenario id, the result, `--build-id` as
`simman_sha`, the model name per role, the device, `read_only`, `skip_verify`, and per
step its result, basis, screenshot, page origin, console messages, page errors, failed
and blocked requests and timing — never a key, an environment variable or a query
value. See `docs/overlay-schema.md` for the fields.

`--skip-verify` turns off the vision verify call of native steps (a `vision` step is
still verified), so a scenario with no `vision` step runs with no API key, for example
one that only navigates and captures. A capture step takes `viewport: true` for an
image of the visible viewport instead of the full page.

A `look` step stores the visible viewport at several scroll positions:
`do: { look: orders, stops: [0, 0.5, 1] }` writes `orders/0.png`, `1.png` and `2.png` under
`--captures` (the top, the middle and the bottom of the page), without changing the viewport
size. Given a rubric and a persona it also judges each image (see below); a score never
changes the run's result. `--color-scheme light|dark` runs the browser in that colour scheme.

SimMan launches its browser with the environment minus every provider key variable
(and any other variable whose name ends in `_API_KEY`). If you pass in a page from a
browser you launched, launch it the same way: `browserEnv()` in
`engine/browser-context.mjs` returns such an environment.

### Judging stored screenshots

`simman judge` scores stored screenshots against a rubric, as a persona, and makes no
browser run:

```bash
simman judge shots/home.png --rubric rubric.yaml --persona persona.yaml \
  --view home --page-state loaded --context '{"size":"desktop","scroll_stop":0}' \
  --build-id "$(git rev-parse HEAD)" --report home.judge.json
```

The rubric's applicability table, keyed by view, page state and persona, decides which
criteria are asked; the model never chooses. Each image is asked `--asks` times (default
5). A reply is read with `JSON.parse` and checked against a strict schema: an extra
field, a score for a criterion that was not asked, a score off the scale or a finding of
another shape is rejected and asked again (up to three retries), and an ask that never
gets a valid reply has no score. Each cell reports every ask's score, the median (the
lower middle value for an even count), the range and how many asks were valid; a cell
with fewer than three valid asks is `unscored`. The `judge` role of the config picks the
provider, model and request settings; the provider's structured-output mode is used where
it has one. See `docs/judge.md` for the rubric and persona schemas and the report.

### Request blocking

Use repeatable `--block <pattern>` flags, or a `block` array in config, to abort
matching requests before navigation. Patterns match URL substrings; `*` is a
simple wildcard, and CLI patterns replace config patterns. Blocked requests are
listed in the JSON report as `{ method, url, i, action }` (query values, URL
credentials and fragments redacted), counted in the human summary, and cannot
satisfy a network truth signal. Synthesis applies the same device, state, and
block protections during exploration and approved execution.

A rule may name methods: `POST /api/orders` aborts only a POST to a matching
URL, so a page can still poll `GET /api/orders`. Methods are comma-separated
(`POST, PUT, DELETE /api/`), in any case; a leading `!` means every method
except those listed (`!GET /api/`). A pattern with no space matches every
method, as before. A rule that holds a space but is not `<methods> <pattern>`
is refused before the run starts.

`--read-only` (or `readOnly: true` in config) aborts every request whose method
is not GET, HEAD or OPTIONS, on every URL, and refuses every WebSocket a page
opens. It needs no `--block` pattern and adds to any you give; a config
`readOnly: true` cannot be turned off from the command line. `simman synthesize
--read-only` applies it to exploration and to the approved run, and its replay
command carries `--read-only`.

`--allow-origin <origin>` (repeatable, or an `allowOrigin` list in config)
confines the browser to the listed origins (`http(s)://host[:port]`, one exact
host each; list the base URL's origin too). A request to any other origin is
aborted and listed like any blocked request: a link to another port, a redirect
to another host, a `goto` with an absolute URL. A popup or new tab that opens
on another origin, or whose first navigation was aborted, is closed. Speculation
rules are made inert by a script SimMan adds to every page; no Chromium switch turns
them off (none of the feature names tried, nor the "Preload pages" setting, did). The
script covers a rule set written in the page's HTML, and one added or exposed by
script through these routes only: `appendChild`, `insertBefore`, `replaceChild`,
`append`, `prepend`, `before`, `after`, `replaceWith`, `replaceChildren`,
`moveBefore`, `insertAdjacentElement`, `insertAdjacentText`, `insertAdjacentHTML`,
`setHTMLUnsafe`, the `Range` methods `insertNode` and `surroundContents`,
`Text.splitText`, the text methods `appendData`, `insertData` and `replaceData`, and
the setters `textContent`, `innerHTML`, `outerHTML`, `innerText`, `outerText`, `text`,
`data` and `nodeValue`, whether the change is to a script or to any child of one. A
script whose type is changed to `speculationrules` after it exists is set back to
`text/plain`: right after the write for `setAttribute`, `setAttributeNS`,
`setAttributeNode`, `setAttributeNodeNS`, `toggleAttribute`, the attribute map's
`setNamedItem` and `setNamedItemNS`, the `type` setter, and an attribute node's `value`,
`nodeValue` and `textContent` (the stored attribute is read after the write, so a value
that converts differently each time or a map from another frame makes no difference), and
at the next microtask for any other route that changes the attribute. A change to such a
script by a route no wrapper sees, in the same task as a retype by such a route, is not
caught.
`document.write` and `document.writeln` refuse, since the parser reads what they write
before any check can run. A rule set named in a `Speculation-Rules` response header is
refused. A route not listed here is not caught.

Under `--read-only` the browser context SimMan creates blocks service workers.

Where the rules are applied:

- Context routing, for every request of every page in the run's context.
- A redirect check on each page, for redirect hops, which routing does not see.
- A browser-level backstop (the Fetch domain on the browser target), for every
  request of every page, popup, iframe and dedicated, shared or service worker
  in the run's browser, initial requests and redirect hops alike, including
  beacons and keepalive requests sent while a page goes away.
- WebSocket routing, for the sockets pages open: a socket is checked as method
  `WEBSOCKET` (so `--read-only` refuses it and `!GET,WEBSOCKET *` would allow it)
  and against the allowlist by its page origin.
- When SimMan launches the browser, it closes it with the policy still in place,
  so a page gets no unprotected moment while it shuts down.

What stays outside: WebSockets opened by a worker (dedicated, shared or
service), and the frames sent over a socket the rules allowed. With a page you
pass in yourself, the backstop applies to the whole browser while the run lasts,
and the policy is removed when the run returns; a service worker that was already
running in that browser before the run can still follow a redirect to another
origin, so create such a context with `serviceWorkers: 'block'`. At most 500 blocked requests are
listed; the report counts the rest in `blockedDropped`.

Truth signals are user-defined — declare your own app's ground truth per step:

```yaml
truth:
  kind: network            # a matching request was observed…
  match: /api/posts        # …whose URL contains this
  method: POST             # optional
# or
truth:
  kind: element_enabled    # a matching element is visible + not disabled
  name: Post Now           # visible/accessible text (or selector: "<css>")
```

When declared, the truth signal is **authoritative over the vision judge** —
hybrid verification, not vibes. (The legacy `posted` / `cta_enabled` string
aliases still parse but are deprecated.)

```bash
npm test            # 219 tests — engine + cli + gate + agent, headless, no API key needed
```

## Synthesis — goal → gate → test

```bash
simman synthesize http://localhost:3100 "compose a post and publish it"
```

The agent explores the page (DOM interactables + screenshot), compiles the goal
into a structured plan, and shows it at the gate:

```
SimMan test plan — scenario "compose-post"
  1. Enter a caption
       do:     fill [data-testid="caption-input"]
       verify: the Post button becomes enabled
  2. Click Post
       do:     tapRole button "Post"   [truth: network /api/posts]
       verify: the post is submitted

gate> [a]pprove · [e]dit in $EDITOR · [r]eject:
```

Nothing touches a real cursor until you approve. The approved plan is saved to
`scenarios/<id>.yaml` — a plain, human-readable artifact that re-runs forever with
**no further LLM synthesis** (`simman run scenarios/<id>.yaml`). Use `--no-run` to
save without executing; exit code 3 means rejected at the gate.

The synthesis model is configurable per role (`synth` in `simman.config.yaml`);
synthesis quality depends on the model — hosted Gemini is the tested default.
