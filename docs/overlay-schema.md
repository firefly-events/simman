# Actual-Manual Overlay Schema

**Status:** canonical reference for `actual-manual` flow-binding overlays  
**Loader:** [`engine/bindings.mjs`](../engine/bindings.mjs)

## Purpose

The flow-bindings overlay is the **thin annotation layer** that tells the vision-cursor
runner *how* to actuate each step of a SimMan scenario. It does not duplicate or replace the
scenario — the scenario (`action` + `expected`) remains the contract; the overlay only
specifies the actuation method.

Design anchor: design-discussion.md §3.5 — "Zero new scenario schema."

## File Location

```text
scenarios/flow-bindings/<scenario-id>.json
```

One overlay file per scenario, co-located with the scenario's YAML. The scenario id is the
stable key; the overlay file is named to match.

## Top-Level Shape

```json
{
  "scenario": "<scenario-id>",
  "steps": [ <step-entry>, ... ]
}
```

`steps` is parallel to the scenario's `steps` array: index 0 of the overlay maps to index 0
of the scenario. The array must be the same length as the scenario's `steps`.

## Step Entry Shape

Every step entry has a required `how` field:

```
how: "native" | "vision"
```

### `how: "native"`

Native steps are executed by the platform runner (Playwright web / Maestro mobile) using
deterministic primitives.

```json
{
  "how": "native",
  "act": "<act>",
  "args": { ... },
  "setup": [ <primitive>, ... ],
  "truth": "<truth-signal>"
}
```

| Field | Required | Description |
|-------|:--------:|-------------|
| `how` | yes | `"native"` |
| `act` | yes | One of: `goto \| fill \| tapRole \| tapText \| wait \| capture \| look` |
| `args` | yes | Act-specific argument map (see below) |
| `setup` | no | Ordered list of native primitives run *before* the action |
| `truth` | no | Authoritative truth-signal for step verification (see below) |

#### `act` Reference

| `act` | `args` shape | Meaning |
|-------|-------------|---------|
| `goto` | `{ "url": string }` | Navigate to URL |
| `fill` | `{ "selector": string, "value": string }` | Fill input matching CSS selector |
| `tapRole` | `{ "role"?: string, "name"?: string }` | Tap element by ARIA role (defaults to `button`), optionally narrowed by accessible name |
| `tapText` | `{ "text": string }` | Tap element whose visible text matches |
| `wait` | `{ "ms"?: number, "selector"?: string }` | Wait for duration (ms) or for selector to appear |
| `capture` | `{ "name": string, "width"?: number, "height"?: number, "viewport"?: boolean }` | Save a full-page PNG under `--captures`; the step passes only when the file is written. With `"viewport": true` the PNG is the visible viewport only and the viewport size is left unchanged (not combinable with `width` or `height`) |
| `look` | `{ "name": string, "stops": number[], "rubric"?: string, "persona"?: string, "view"?: string, "page_state"?: string, "asks"?: number }` | For each scroll stop, scroll, settle and save one PNG of the visible viewport as `<--captures>/<name>/<index>.png`; the viewport size is never changed. With `rubric` and `persona` also judge each image. The step passes only when every image is written; a judge result never changes it. See "The look act" below |

For native `fill`, a value written as `{{waitFile:/absolute/path}}` waits for
that file to contain non-empty text, trims it, and fills the field. The wait is
bounded by `SIMMAN_WAITFILE_TIMEOUT_MS` (default 60 seconds).

In a scenario file the viewport option is written beside the name:
`do: { capture: home, viewport: true }`. Without it a capture is full-page, as before.

### The look act: scroll stops, file names, the optional judge

```yaml
- action: Look at the orders table
  expected: The table is stored at the top, the middle and the bottom
  do: { look: orders, stops: [0, 0.5, 1] }
```

- **Scroll stops.** `stops` is a list of 1 to 20 numbers from 0 to 1. For a stop `f` the
  document's scrolling element is scrolled to `f × (scrollHeight − clientHeight)`: 0 is the
  top, 1 the bottom, 0.5 halfway. The page then settles (as before a capture), the same stop is
  applied again with the settled heights, and one PNG of the visible viewport is taken. A page
  that scrolls inside its own container does not move: the stop is a position of the document.
  A settle ends after at most 10 seconds, timed outside the page, even when the page never lets
  its own frames or clock run.
- **File names.** A stop is named by its index in the list, never by its value:
  `stops: [0, 0.5, 1]` stores `<--captures>/<name>/0.png`, `1.png` and `2.png`. The folder is
  created (mode 0700) when missing; it must be a folder, not a link, owned by the user running
  SimMan, that group and others cannot write. Each file is created with mode 0600 and must not
  exist yet, so an image is never overwritten and a link at the file's own name is never
  followed. The file is opened through the folder's path, so after each open SimMan checks that
  the new file is in that same folder (on Linux by the descriptor's own path in /proc, elsewhere
  by the file's device and inode) and that the folder still has the device and inode it had at
  the start. If the folder was swapped during the look (for a link or for another folder), the
  new file, still empty, is removed and the step fails before anything is written into it. The
  same holds for each `<index>.judge.json`.
- **Viewport.** The viewport size is never set; every image is the device's viewport (from
  `--device`). If the size after the step differs from the size before it, the step fails.
- **Judging (optional).** With `rubric` and `persona` (file paths; a relative path is read from
  the scenario file's folder), `view` and `page_state` (ids), each stored image is judged as
  `simman judge` judges it (`docs/judge.md`), with `asks` asks (default 5) and the context
  `{ "scroll_stop": <index> }`, plus `"condition": "light" | "dark"` when `--color-scheme` is
  given. Each report is written beside its image as `<index>.judge.json` (mode 0600), and the
  image path it names is `<name>/<index>.png`. `rubric` and `persona` come together or not at
  all; `view`, `page_state` and `asks` need them. Both files are read and checked before the
  browser starts, and the run then needs the `judge` role's key; a look that only stores needs
  no key (with `--skip-verify` and no `vision` step, the run makes no provider call).
- **The result.** A look step passes when every image was written. Scores, unscored cells, a
  judge error or a rubric that does not select any criterion are recorded in the step's `look`
  entry on stdout (`images`, `scroll`, and `judge[]` with `{ stop, report, cells, scored }` or
  `{ stop, report: null, error }`) and never change the step's result, `flowPassed` or the exit
  code. `scroll` holds one `{ top, scrollHeight, clientHeight }` per stop, as the page reported
  them when its image was taken (a value that is not a finite number is `null`): a page whose
  scroll range is faked, or that scrolls inside its own container, shows there. A look is never sent to the vision verifier. Each provider call of the judge is counted
  in the run report's `usage`.
- A look is a step's act only; it is refused as a `setup` primitive.

### Run options: `--report`, `--build-id`, `--skip-verify`, `--color-scheme`

`simman run <scenario> --report <file>` also writes a run report to `<file>` (JSON) and
each step's viewport-sized screenshot to `<file>.steps/NN.png` (`NN` is the zero-based step
index). Neither may exist before the run; the folder is created with mode 0700 and every
file with mode 0600. What is printed on stdout does not change.

The report is built from a fixed list of fields; nothing else is written:

| Key | Meaning |
|-----|---------|
| `schema` | `1`. A reader rejects another version and any key it does not know |
| `scenario` | The scenario id |
| `result` | `"pass"` or `"fail"` |
| `simman_sha` | The value of `--build-id`, or `null` |
| `models` | The model name per role (`grounding`, `verify`, `synth`, `judge`) |
| `device` | `WxH[@scale][,touch]` |
| `read_only`, `skip_verify` | Whether the run had `--read-only` and `--skip-verify` |
| `steps[]` | One entry per step, below |
| `usage` | `{ calls, input_tokens, output_tokens }`: the total of every provider call of the run (a call whose reply reported no usage, or that failed, is counted and adds no tokens). Absent when the run made no provider call |

Each step holds `action`, `result` (`"pass"` or `"fail"`), `basis` (`truth`, `native-act` or
`vision-verify`), `screenshot` (relative to the report's folder, or `null`), `page_origin`
(scheme, host and port of the page when the step ended; no path or query), `console[]`,
`page_errors[]`, `failed_requests[]` (`{ method, url, error }`, or `{ method, url, status }`
for an HTTP status of 400 or more), `blocked[]` (`{ method, url }`) and `timing_ms`.
Console messages and page errors are page-controlled text: each is cut to 500 characters, at
most 50 are kept per step, every control, format, private-use, unassigned or lone-surrogate code
point (Unicode category C, which includes tag characters), line and paragraph separators and
variation selectors are removed, and a URL inside one is redacted; then any query or fragment value
or `user:password@` left in the text (a URL cut short by a bracket or a quote, a scheme-relative
`//host/?q=` or `//host#access_token=`, a bare `#k=v`) is removed too. Every URL in the report has
its credentials and fragment removed and every query value replaced, as in the `blocked` list,
and is cut to 2,048 characters.

`--build-id <id>` is stored as `simman_sha`, as given. SimMan does not look it up.

`--skip-verify` is opt-in: a native step then makes no vision verify call (its act, or its
truth signal, decides it), and a `vision` step is still verified. A scenario with no
`vision` step then needs no API key. It is a command-line flag only; a config or scenario
file cannot turn it on.

`--color-scheme light|dark` creates the browser context with that colour scheme, so the page's
`prefers-color-scheme` media queries match it. Any other value exits 2 with an error naming the
flag. Without the flag nothing is set, as before. It is a command-line flag only.

### `how: "vision"`

Vision steps are actuated by the vision-cursor (Qwen2.5-VL grounding + real pointer click).
The model locates the target from a screenshot; the runner does not use selectors.

```json
{
  "how": "vision",
  "target": "<label describing the UI element>",
  "setup": [ <primitive>, ... ],
  "truth": "<truth-signal>"
}
```

| Field | Required | Description |
|-------|:--------:|-------------|
| `how` | yes | `"vision"` |
| `target` | yes | Human-readable label the model uses to ground and click |
| `setup` | no | Native primitives run before the vision action |
| `truth` | no | Authoritative truth-signal for step verification |

## `setup[]` — Pre-action Primitives

`setup` is an optional list of native primitives executed in order before the step's main
action. Use it when a CTA must be enabled or a precondition satisfied before the primary
gesture.

Each setup item is a native primitive (same `act`/`args` shape as a native step, without
`how`):

```json
"setup": [
  { "act": "fill", "args": { "selector": "[data-testid=caption-input]", "value": "Hello" } }
]
```

## `truth` — Authoritative Verification Signal

`truth` is optional and, when present, is the **authoritative backstop** for
step verification. Vision verify runs alongside; if they diverge, the truth-signal wins and
the divergence is recorded.

This is necessary because vision cannot reliably read enabled/disabled state, and ephemeral
toasts vanish before a screenshot can capture them.

### Object form (preferred)

Declare your own app's ground truth per step:

```yaml
# network: the app fired a matching request (success API call observed)
truth:
  kind: network
  match: /api/orders        # URL substring
  method: POST              # optional; any method when omitted

# element_enabled: a matching element exists, is visible, and not disabled
truth:
  kind: element_enabled
  name: Submit              # visible/accessible text (or use selector)
  role: button              # optional; default button-like elements
  # selector: "#submit"     # css alternative to role/name
```

| Kind | Verification method |
|------|---------------------|
| `network` | A request whose URL contains `match` (and matches `method`, if given) was observed during the run |
| `element_enabled` | An element matched by `selector` or `role`+`name` exists, is visible (width > 0, opacity > 0.1), and is not disabled / `aria-disabled` |

### Legacy string aliases (deprecated)

| Value | Equivalent object form |
|-------|------------------------|
| `posted` | `{ kind: network, match: /api/social/post, method: POST }` |
| `cta_enabled` | `{ kind: element_enabled, role: button, name: post now }` |

These match the app SimMan was extracted from; prefer the object form for your own app.

## Validation Rules

The loader (`loadBindings`) validates and throws on:

- `scenario` is missing or not a non-empty string
- `steps` is missing or not a non-empty array
- Any step has an unknown `how` (not `native` or `vision`)
- A `native` step is missing `act` or `args`
- A `native` step has an unknown `act`
- A `vision` step is missing `target`
- Any step declares `truth` with an unknown alias, an unknown `kind`, a `network` truth without `match`, or an `element_enabled` truth without `selector`/`name`
- Any setup item is missing `act` or has an unknown `act`

Errors name the `scenarioId` and the step index (e.g., `scenario "flayr-campaign-compose" step 2`).

## Worked Example — `flayr-campaign-compose`

```json
{
  "scenario": "flayr-campaign-compose",
  "steps": [
    {
      "how": "native",
      "act": "goto",
      "args": { "url": "https://app.flayr.com/campaigns/new" }
    },
    {
      "how": "native",
      "act": "fill",
      "args": { "selector": "[data-testid=caption-input]", "value": "Summer drop 🌊" },
      "truth": "cta_enabled"
    },
    {
      "how": "vision",
      "target": "Post Now button",
      "setup": [
        {
          "act": "fill",
          "args": { "selector": "[data-testid=caption-input]", "value": "Summer drop 🌊" }
        }
      ],
      "truth": "posted"
    }
  ]
}
```

**Step 0** — native goto navigates to the compose page.  
**Step 1** — native fill types the caption; `truth: cta_enabled` is the authoritative check
that the Post Now CTA became active.  
**Step 2** — vision grounding clicks Post Now (selectorless, pixel-grounded); `setup` re-fills
the caption in case of prior page reset; `truth: posted` catches the network event
authoritatively even if the confirmation toast has already dismissed.
