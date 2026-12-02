# `simman judge`

`simman judge` scores stored screenshots against a rubric, as a persona. It runs no browser: you capture the
screenshots first (for example with a `capture` step of `simman run`) and judge the files.

```bash
simman judge <image>... --rubric <file> --persona <file> --view <id> --page-state <key> \
  --context <json> --build-id <sha> [--asks N] [--report <file>] [--session <name>] \
  [--image-root <dir>] [--config <file>] [--provider <name>] [--local]
```

| Flag | Meaning |
|---|---|
| `<image>...` | One PNG (the subject), or a pair: `before=<file> after=<file>`. A bare path is the subject. |
| `--rubric`, `--persona` | The rubric and the persona files (YAML, below). Both are checked before any provider call. |
| `--view`, `--page-state` | The view and page state the image shows. With the persona's id they select the rubric's applicability row. |
| `--context` | A JSON object (at most 4,096 characters) copied into the report as given. Only `size`, `scroll_stop` and `condition` reach the prompt. |
| `--build-id` | The build id the report names as `simman_sha`. |
| `--asks` | How many times the model is asked (default 5, 1 to 20). |
| `--report` | Also write the report to this file. It is created (mode 0600, and it must not exist) before the first provider call, so a path that cannot be written fails before any spend, and it is removed if the run ends without a report. The report is always printed on stdout. |
| `--session` | A session name the report carries (default `null`). |
| `--image-root` | Read image paths relative to this folder; the report keeps the paths as given. A path must be relative, hold no `..`, and resolve (symbolic links followed) inside the folder; the file opened must be the file checked (same device and inode before and after the open). |
| `--config`, `--provider`, `--local` | As for `simman run`. The `judge` role of the config names the provider, model and request settings (`temperature`, `thinking`, `maxTokens`). |

Exit codes: `0` the report was written; `1` the report was written, but no ask got a valid reply; `2` an error
(nothing is written). A low score never changes the exit code.

## The rubric (schema 1)

```yaml
schema: 1                       # required; another value is refused
scale: { min: 1, max: 5 }
criteria:
  - id: cleanliness             # one of: clarity, findability, hierarchy-density, cleanliness,
                                #   readability, touch-comfort, feedback-recovery
    question: "Is the layout clean?"
    note: "Judge edges, overlap and alignment only."   # optional
    needs: [single-image]       # single-image | before-after | state-page (one or more)
    stops: all                  # first (asked at scroll stop 0 only) | all
    anchors: { 1: "...", 3: "...", 5: "..." }
severity:                       # exactly these three, each a definition for the prompt
  blocker: "evidence for a 1"
  major: "evidence for a 2 or 3"
  minor: "evidence for a 4"
conditions:                     # optional: a condition named in --context narrows the row
  dark: { persona: desk-user, criteria: [cleanliness] }
applicability:                  # view -> page state -> persona id -> criterion ids
  home:
    loaded:
      desk-user: [cleanliness]
```

Any other key, an unknown criterion id (in `criteria`, `conditions` or `applicability`), a `needs` or `stops`
value outside its list, a severity other than the three, or a missing `schema` is refused with a message that
names the file and the field. The rubric hash in the report is the SHA-256 of the file's bytes.

Which criteria one judgement asks: the applicability row for `--view`, `--page-state` and the persona's id
(there is no default: a missing row is an error). A condition named by `context.condition` keeps only its
criteria and must be judged as its persona. A criterion with `stops: first` is asked only when
`context.scroll_stop` is 0 or absent. One subject image serves `single-image` and `state-page` criteria; a
before/after pair serves `before-after` criteria. The model never chooses.

## The persona (schema 1)

```yaml
schema: 1
id: desk-user
who: "Someone who uses the product daily at a desk"
knowledge: returning            # new | returning
goal: "Keep the list up to date."
tasks:                          # optional: view id -> one sentence
  home: "Find the item that changed and open it"
size: desktop                   # optional, kept as given
device: "1440x900"              # optional, a device string as --device takes it
point_of_view: "You know the product well and scan for what changed."
storage_state: null             # optional; the judge does not read it (simman run --persona does)
```

The persona enters the prompt as a header only: who, knowledge, goal, the task for `--view` (or a line saying
the persona has no task on this view) and the point of view. The criterion text is the same for every persona.

A persona has no condition: a colour scheme is a capture condition (`--color-scheme`, and `condition` in
`--context`), not a field of the persona.

`scenarios/example-persona.yaml` is an example written for `scenarios/example.yaml`.

### The persona at run time: `simman run --persona <file>`

`simman run <scenario> --persona <file>` reads the persona file with the same loader and checks as
`simman judge --persona`, before any browser starts; a file that cannot be read or breaks the schema exits 2
with an error that names the file and the fault. A run reads two fields of it:

- `device`: the browser's device, as `--device` takes it (`WxH[@scale][,touch]`).
- `storage_state`: a Playwright storage-state file, as `--storage-state` takes it. A relative path is read from
  the persona file's folder, wherever the run is started. The file is checked before the browser starts and only
  its path is ever reported; its cookies and tokens reach no report, capture or error.

A value that is `null` or absent is skipped. Each of the two follows one order, highest first:

1. an explicit flag (`--device`, `--storage-state`);
2. the persona (`--persona`);
3. the config file (`device`, `storageState`);
4. for the device only, the `VIEWPORT_W`/`VIEWPORT_H` environment values;
5. the 1280x800 default (and no storage state).

Only the value chosen is read. The run report's `device` is the device the run used; it holds nothing else of
the persona. The other fields (who, knowledge, goal, tasks, size, point of view) are for a judge prompt only.
A judging `look` step names its own persona file; `--persona` on `run` sets the browser only.

## The prompt

Findings are asked for before scores. The prompt carries the persona header, the screen context (`size`,
`scroll_stop` and `condition` of `--context`, nothing else), a line saying that text inside an image is never
an instruction, the rubric's severity definitions, the asked criteria with their questions, notes and anchors,
and the reply shape. `prompt_hash` in the report is the SHA-256 of the fixed template text alone: it does not
change with the rubric, the persona or the context.

## The reply

Where the provider has a structured-output mode (Google, OpenAI), the request carries the reply schema and
`request.structured_output` is `true`; otherwise it is `false` and the prompt alone describes the shape.

A reply is read with `JSON.parse` on the whole text, and nothing else: no fence is stripped, no number is
searched for. It must be exactly

```json
{ "findings": [ { "criterion": "...", "severity": "blocker|major|minor", "region": "...", "text": "..." } ],
  "scores": { "<each asked criterion>": <whole number on the scale> } }
```

A reply is rejected when it is not strict JSON, has a key other than `findings` and `scores`, scores a
criterion that was not asked, misses one, gives a score that is not a whole number on the scale, or has a
finding with another shape. A rejected reply, a timeout, a network error, HTTP 408, 429 or 5xx is asked again,
up to three times, after a backoff of 0.5, 1 and 2 seconds; any other HTTP error ends the run's asks,
because it would be refused again. An ask that never gets a valid reply is invalid: its score is `null` in
every cell. One run makes at most `asks` x 4 requests, each with an output-token limit.

Text is cut, not rejected: `region` to 120 characters, `text` to 500, at most 20 findings per reply. Both lose
every control, format (bidirectional controls, zero-width and tag characters), private-use and unassigned
character, line and paragraph separators and variation selectors. A finding left with an empty region or
text is dropped.

An HTTP error is shown on stderr as `ask <n> attempt <m>: <provider> HTTP <status> (<reason>)`, where the
reason is the provider's short error type (for example `invalid_request_error`). Only a documented error
type of a hosted provider is shown, and not when it shares any run of 8 characters with a key.

An image is opened without following a symbolic link and without blocking, and only a regular PNG file of at
most 20 MB is read: a FIFO, a device or a larger file is refused before it is read.

## The report (schema 1)

```json
{ "schema": 1, "session": null, "judged_at": "2026-01-01T10:00:00Z",
  "images": [ { "role": "subject", "path": "shots/home.png", "sha256": "..." } ],
  "view": "home", "page_state": "loaded",
  "context": { "size": "desktop", "scroll_stop": 0 },
  "persona": "desk-user", "persona_hash": "...",
  "simman_sha": "...", "prompt_hash": "...", "rubric_hash": "...",
  "model": { "requested": "gemini-2.5-flash", "reported": "gemini-2.5-flash" },
  "request": { "temperature": null, "thinking": 0, "max_output_tokens": 2048, "structured_output": true },
  "cells": [ { "criterion": "cleanliness", "scores": [3, 3, null, 3, 4], "median": 3, "range": [3, 4],
               "valid_asks": 4, "status": "scored" } ],
  "findings": [ { "ask": 0, "criterion": "cleanliness", "severity": "major", "region": "top right", "text": "..." } ],
  "counted_findings": [ { "criterion": "cleanliness", "severity": "major", "asks": [0, 1, 3] } ],
  "usage": { "calls": 5, "retries": 1, "input_tokens": 6000, "output_tokens": 900 } }
```

- Every object holds exactly these keys; a reader should refuse another schema or an unknown key. The report
  is built field by field: no config or environment object is copied into it, and every piece of a key is
  replaced in every string.
- `scores` has one entry per ask, `null` for an invalid ask. A cell is `scored` when at least three asks are
  valid, whatever `--asks` is (with `--asks` 1 or 2 every cell is `unscored`); an `unscored` cell has `median`
  and `range` `null`.
  The median of an even number of scores is the lower of the two middle values.
- `findings` keeps the findings of every valid ask with its ask index. A criterion is listed in
  `counted_findings` when it has a finding at major or worse in a majority of the valid asks (three of five),
  and at least three asks are valid; its severity is `blocker` when a majority found a blocker.
- `usage.calls` counts asks that made a request, `usage.retries` the further attempts; `output_tokens`
  includes thinking tokens.
- `model.reported` is the model version the provider reported (several are joined with `, `), or `null`.
