# translation-extractor

> AST-based command-line tool that scans any React / Next.js project for translation keys and diffs them against an existing translation resource file. Built to live next to a real codebase, not as a global black box.

[![status: alpha](https://img.shields.io/badge/status-alpha-orange)](#roadmap)
[![node](https://img.shields.io/badge/node-%E2%89%A520-blue)](#requirements)
[![license](https://img.shields.io/badge/license-TBD-lightgrey)](#license)

---

## Why this exists

If you've ever shipped a multi-language React or Next.js app, you've felt at least one of these:

1. **Drift between code and translation files.** Engineers add a new `<Trans localKey="…">…</Trans>` or `t("…", { __default__: "…" })` and forget to update the locale JSON. Translators don't know it exists.
2. **Orphaned translations.** A screen gets deleted but its keys live forever in the resource file, bloating bundles and confusing translators.
3. **Inconsistent defaults.** The same key has different fallback strings in different files (`"Close"` here, `"Fermer"` there). When the key gets translated, only one wins — silently.
4. **Regex extractors miss things.** Template literals, nested JSX, JSX attributes — naive scanners produce noisy or incomplete output.

This tool addresses all four by walking the **Babel AST** (no regex) and producing deterministic, comparable output.

## Main goal

**Give every React/Next.js project a single source of truth for "what translation keys exist in this codebase right now" — and a one-command way to see what's missing or orphaned in any translation resource file.**

The output is plain JSON, language-keyed, sorted, and reproducible — designed to be fed straight into translation tooling, CI checks, or a human translator's workflow.

---

## Features

- **AST-based extraction** via `@babel/parser` — no regex matching, full TypeScript + JSX support.
- **Wide pattern coverage**: `t("k", { __default__ })`, `t("k") || "fallback"`, bare `t("k")`, and any JSX element with `localKey` / `localeKey` attribute.
- **Deterministic output.** File order is sorted; conflict resolution is stable across runs.
- **Diff against resource files.** Find what's missing in either direction, with a single command.
- **Two-way log + console.** Console gets short, colored output; log files stay plain text with absolute paths for clickability.
- **Per-run timestamped artifacts.** Every run writes its own JSON + log without overwriting previous results.
- **Zero production deps.** Devtool only — never bundled into your app. The four runtime deps are Babel (parser/traverse/types) + fast-glob.
- **TTY-aware coloring** with `NO_COLOR` support and color-stripped log files.

## Commands at a glance

| Command | Purpose |
|---|---|
| `yarn extract` | Scan a project's source and write a sorted JSON of every translation key + default value found |
| `yarn diff` | Compare the extractor's output against a translation resource file; emit two diff JSONs |
| `yarn translate` | Translate extracted English keys into selected target languages via a local Ollama instance |
| `yarn help` | Print extractor CLI help |

Each command is a one-line yarn script wrapping `tsx`. They can also be invoked directly: `npx tsx src/index.ts`, `npx tsx src/diff.ts`, `npx tsx src/translate.ts`.

## The pipeline

The three commands compose into a natural workflow:

```
your-app/src/  ──yarn extract──▶  output/…_translation_extractor.json
                                            │
                                            ▼
       resource translations  ──yarn diff──▶  diff-output/…/
                                                ├─ missing_in_resource.json   ◀──────┐
                                                └─ missing_in_extractor.json         │
                                                                                     │
                                                                  yarn translate ────┘
                                                                          │
                                                                          ▼
                                                      translate-output/…/translation.json
```

- **`extract`** finds every key in your code.
- **`diff`** shows what's missing from your translation resource (and what's orphaned).
- **`translate`** turns the "missing" list into a multi-language JSON via a local LLM.

Each tool's output is a valid input for the next.

---

## Requirements

- **Node.js ≥ 20** (the script uses native `fs/promises`, `readline/promises`, and ESM)
- **Yarn 1.x** or any package manager (npm works too — see [Install](#install))

## Install

```bash
git clone https://github.com/your-org/translation-extractor.git
cd translation-extractor
yarn install
```

To make the `translation-extractor` command available globally:

```bash
yarn link
# now from any directory:
translation-extractor --src /path/to/some/src
```

---

## Quick start

### Extract every key from a project

```bash
yarn extract -- --src /path/to/your/app/src
```

Produces:

```
output/25_may_03_15_22pm_translation_extractor.json
logs/25_may_03_15_22pm_translation_extractor.log
```

### Compare against an existing translation file

```bash
yarn diff -- --src /path/to/your/app/src --resource ./resources/translations.json
```

Produces:

```
diff-output/25_may_03_16_05pm/
  ├── missing_in_resource.json     ← keys present in code, missing in translation file
  ├── missing_in_extractor.json    ← keys present in translation file, no longer used in code
  └── 25_may_03_16_05pm_translation_diff.log
```

That's the entire workflow.

---

## `yarn extract` — detailed usage

Scans a directory tree for `.ts` / `.tsx` / `.js` / `.jsx` files, parses each with Babel, and writes one JSON containing every key + default value found.

### Patterns matched

| Source pattern | Extracted entry |
|---|---|
| `t("k", { __default__: "v" })` | `{ "k": "v" }` |
| `t("k") \|\| "fallback"` | `{ "k": "fallback" }` |
| `t("k")` (no fallback) | `{ "k": "__missing_default__" }` |
| `t("k", { __default__: someVar })` | `{ "k": "__dynamic__" }` |
| `` t(`a.${slug}.n`) `` | `` { "a.${slug}.n": "__dynamic__" } `` |
| `<Trans localKey="common.back">Back</Trans>` | `{ "common.back": "Back" }` |
| `<Trans localKey="x">Hello <strong>world</strong></Trans>` | `{ "x": "Hello <strong>world</strong>" }` |
| `<Trans localKey={\`a.${slug}.n\`}>{name}</Trans>` | `` { "a.${slug}.n": "__dynamic__" } `` |
| `<MyCustomTrans localeKey="…">…` | (matches any JSX attribute named `localKey` **or** `localeKey`) |

### Options

| Flag | Default | Behavior |
|---|---|---|
| `--src <path>` | `.` | Root directory to scan |
| `--out <path>` | _(auto)_ | Explicit output JSON file (overrides `--output-dir`) |
| `--output-dir <path>` | `./output` | Directory for auto-named output JSON |
| `--log-dir <path>` | `./logs` | Directory for the per-run log file |
| `--no-log` | `false` | Disable writing the per-run log |
| `--lang <code>` | `en` | Top-level language key in the output JSON |
| `--include-dynamic <bool>` | `true` | Emit dynamic keys with `"__dynamic__"` value |
| `--include-missing <bool>` | `true` | Emit `"__missing_default__"` when no fallback found |
| `--fail-on-conflict <bool>` | `false` | Exit code 1 if any duplicate key disagrees |
| `--pretty <bool>` | `true` | Pretty-print output JSON |
| `--debug <bool>` | `false` | Verbose per-file logs; also parse files >1 MB |
| `--help` / `-h` | | Print help and exit |

Boolean flags accept `--flag`, `--flag=true`, `--flag false`, `--flag=no`, etc.

### Auto-naming

When `--out` is omitted:

```
{output-dir}/{timestamp}_translation_extractor.json
{log-dir}/{timestamp}_translation_extractor.log
```

Timestamp format: `DD_mon_HH_MM_SS{am|pm}` in local time (e.g. `10_may_11_52_30pm`).

### Output format

```json
{
    "en": {
        "answer.${slug}.name": "__dynamic__",
        "common.back": "Back",
        "screens.question.submissionFailed": "Questionnaire/Submission Failed!",
        "screens.question.submissionSuccessful": "Questionnaire/Submission Successful!",
        "screens.question.title": "Questionnaire"
    }
}
```

Sorted alphabetically by key. Deterministic across runs (provided the input source tree hasn't changed).

### Conflict handling

When the same key is used in multiple places with **different** default values, the extractor:

1. **Keeps the first** discovered value (in sorted file order, so it's stable across runs).
2. Logs a `CONFLICT` warning to console + log with both file:line locations.
3. Continues — unless `--fail-on-conflict` is set, in which case it exits 1 **after** writing output.

Example:

```
CONFLICT  common.close
  kept:  "Close"    (src/components/RefundModal.tsx:191)
  seen:  "Fermer"   (src/components/StoryModal.tsx:100)
```

These usually reflect real translation hygiene bugs in the scanned codebase — fix them at the source.

---

## `yarn diff` — detailed usage

Compares the extractor's keys against a translation resource file (e.g. your locale JSON from i18next, react-i18next, or any translation platform export) and emits two JSON files showing what's missing in each direction.

### How to run

**Interactive** (prompts for both paths):

```bash
yarn diff
```

**Scriptable** (CI / automation):

```bash
yarn diff -- \
  --src /path/to/webapp/src \
  --resource /path/to/translations.json
```

`--src` accepts either:
- a **directory** — runs the extractor in-process against it
- a **JSON file** — uses it directly (must be `{ "en": { key: value, … } }` or flat `{ key: value, … }`)

`--resource` is a JSON file. The script auto-detects:
- **Language-wrapped** format (e.g. `{ "en": { … }, "fr": { … } }`) — picks the `en` slice
- **Flat** format (`{ key: value, … }`) — uses as-is

### What gets produced

```
diff-output/{timestamp}/
  ├── missing_in_resource.json   ← keys present in code, missing in resource
  ├── missing_in_extractor.json  ← keys present in resource, no longer in code
  └── {timestamp}_translation_diff.log
```

Both JSON files use the `{ "en": { key: value, … } }` shape — directly drop-in to feed back into translation tooling.

### Diff rules

| Extractor value | Resource value | Behavior |
|---|---|---|
| `"text"` | `"text"` | match — no diff |
| `"text"` | absent | → `missing_in_resource.json` |
| `"text"` | `""` (empty) | → `missing_in_resource.json`; the empty resource key is **listed in the log** |
| absent | `"text"` | → `missing_in_extractor.json` |
| `"__dynamic__"` | anything | skipped entirely; total count logged |
| `"__missing_default__"` | absent | → `missing_in_resource.json` with that sentinel (signals you need to fix both code AND resource) |

### Example run

```
$ yarn diff -- --src ../webapp/src --resource ./resources/AcusoloMobileApp-740aa9.json

[translation-diff] run started 2026-05-25T09:00:13.118Z
[translation-diff] output  /…/diff-output/25_may_03_00_13pm
[translation-diff] source  /…/webapp/src (directory)
[translation-diff] resource /…/AcusoloMobileApp-740aa9.json

Running extractor on: /…/webapp/src
  scanned 477 files, parsed 476, 1023 keys (40 conflicts)

Loading resource: /…/AcusoloMobileApp-740aa9.json
  picked lang: en  (available: ar, bn, de, en, en-us, es, fr, it, ja, nl, pt)
  keys in resource[en]: 1993

Empty-value keys in resource (treated as missing): 2
  - screens.categoryDetail.title
  - screens.programmeDetail.title

Skipped from comparison — __dynamic__ keys in extractor: 101

Extractor keys       : 1023
Resource keys        : 1993
Dynamic skipped      : 101
Missing in resource  : 100   (in extractor, not in resource)
Missing in extractor : 1169  (in resource, not in extractor)
Output dir           : diff-output/25_may_03_00_13pm
  ├─ missing_in_resource.json
  ├─ missing_in_extractor.json
  └─ 25_may_03_00_13pm_translation_diff.log
```

---

## `yarn translate` — detailed usage

Interactive script that takes the extractor's English keys and translates them into selected target languages via a local [Ollama](https://ollama.ai) instance. Output is a per-run timestamped directory with one multi-language JSON file.

### Prerequisites

- A running Ollama server reachable at `$OLLAMA_URL` (default `http://172.25.80.1:11434`).
- At least one model pulled (e.g. `ollama pull gemma4:latest`).

### How to run

```bash
yarn translate
```

Walks the user through three interactive steps.

### [Step 1/3] Input

A selector with three sources:

1. **Pick from recent** — the 5 most recent `diff-output/*/missing_in_resource.json` files, each annotated with key count and age (`5m ago`, `2h ago`, …). One-keypress quick pick.
2. **Paste a JSON file path** — type or paste any path. Validated to exist, end in `.json`, and parse cleanly. Loops on invalid input.
3. **Paste content inline (multi-line)** — opens a multi-line modal with bracketed-paste support. Enter submits, Shift+Enter inserts a newline.

Auto-detects JSON shape: extractor-style `{ "en": { … } }` uses the `en` slice; flat `{ key: value }` is used as-is.

### [Step 2/3] Target languages

Searchable multi-select checkbox populated from `data/languages.json` (filtered to `active: true`, with `en` excluded since it's the fixed source).

```
Select target languages (type to filter, space to toggle, enter to confirm):
> ar       Arabic  (العربية)
  bn       Bangla  (বাংলা)
  de       German  (Deutsch)
  ...
```

### [Step 3/3] Model

Fetches the running Ollama's installed model list via `GET /api/tags` and shows them in a selector.

### Execution

The script renders the prompt template at `prompt/translation-prompt.md` with the picked languages and source JSON, then streams the response. The terminal shows:

- A `Thinking Process:` section (dim) while the model plans
- A `Response:` section with **incrementally pretty-printed JSON** — open/close braces, commas, and colons are reflowed live so the streaming JSON reads naturally
- A sticky status footer with elapsed time, token count, token rate, KB streamed

When done, a summary block prints timings, token counts from Ollama, and the final output paths. The output JSON goes through a defensive normalizer that guarantees every requested language has every input key (missing keys fill in as `""`, never absent).

### Output

```
translate-output/{timestamp}/
  ├── translation.json
  └── {timestamp}_translate.log
```

Shape:

```json
{
  "en": { "common.back": "Back",   "common.cart": "Cart"   },
  "fr": { "common.back": "Retour", "common.cart": "Panier" },
  "ar": { "common.back": "رجوع",   "common.cart": "عربة"   }
}
```

- Top-level language order: `en` first, then targets in the order you picked them.
- Inside each language: keys sorted alphabetically.

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `OLLAMA_URL` | `http://172.25.80.1:11434` | Base URL to your Ollama server |
| `OLLAMA_TIMEOUT_MS` | `1800000` (30 min) | Total budget per generate request |
| `NO_COLOR` | _unset_ | Disable ANSI colors |

### Translation rules (enforced by the prompt template)

- Output is JSON only — no fences, no explanation.
- Every requested language has every input key. Same spelling, same casing.
- Placeholders are preserved verbatim: `{date}`, `{{name}}`, `%s`, `:id`, `<strong>`, `${slug}`, etc.
- Brand names, code identifiers, and technical terms are left untranslated.
- `"__missing_default__"` and `""` pass through every language unchanged — they signal upstream gaps that translation can't fix.

### Validation

After parsing the model's output, the script checks that every expected language is present and every expected key is present in each language. Warnings print in yellow under `⚠ Validation warnings:`. The output JSON is still written — defensive normalization fills any gaps with `""` so the file is always usable.

---

## File scanning

Files included by default:

```
**/*.{ts,tsx,js,jsx}
```

Ignored directories:

```
**/node_modules/**
**/.git/**
**/.next/**
**/dist/**
**/build/**
**/coverage/**
**/public/**
**/vendor/**
**/*.generated.*
```

Files **larger than 1 MB** are skipped unless `--debug` is set. Bigger files are usually generated or minified — parsing them with Babel is slow and almost never produces useful translation keys.

---

## Colored output

Console output uses ANSI colors when stdout is a TTY:

| Color | Meaning |
|---|---|
| **dim** | Labels (`Scanned:`, `Parsed:`, …) |
| **bold** | Numeric values |
| **green** | Ok states (`kept:`, `[parsed]`, `Conflicts: 0`) |
| **yellow** | Warnings (`seen:`, non-zero conflict / skipped counts, `[stat-error]`) |
| **red** | Errors (`CONFLICT`, `[parse-error]`, `[fatal]`) |
| **cyan** | Filesystem paths |
| **bold magenta** | Translation keys in conflict reports |

**Auto-disabled** when:
- Piping to a file or another command
- Non-TTY environments (CI, scripts)
- `NO_COLOR=1` is set

```bash
NO_COLOR=1 yarn extract -- --src ./src
```

**Log files always strip ANSI codes** — they stay plain text and grep-friendly. They also use absolute paths so they remain clickable when opened later in an IDE.

---

## How it works — design notes

- **Parser:** `@babel/parser` with the `typescript`, `jsx`, `decorators-legacy`, `classProperties`, `objectRestSpread`, `optionalChaining`, `nullishCoalescingOperator`, and `importMeta` plugins.
- **Traversal:** Three visitor types — `LogicalExpression` (for `t() || "fallback"`), `CallExpression` (for plain `t(...)` calls), `JSXOpeningElement` (for `<… localKey=…>`).
- **Concurrency:** File I/O and parsing happen in parallel workers (one per CPU). Records are then merged into the central registry **in sorted file order** for deterministic conflict resolution.
- **Logging:** A custom `LogTee` mirrors `console.*` to a write stream while stripping ANSI codes. It supports a `dual()` helper for emitting different strings to console (colored, short paths) vs log (plain, absolute paths).

Full design plans live in [`docs/plans/`](./docs/plans/).

---

## What it doesn't do (intentionally)

- Doesn't extract `params={{...}}` — only keys and defaults.
- Doesn't strictly track `useTranslation()` imports — matches `t(...)` by identifier name only (heuristic). Safe for codebases where `t` is reserved for translation.
- Doesn't parse ICU plurals/selects in extracted strings.
- Doesn't watch for changes — single-shot only.
- Doesn't write to source files — only the configured output JSONs.

If you need any of these, file an issue or open a PR.

---

## Development

Project structure:

```
translation-extractor/
├── src/
│   ├── index.ts                    the extractor CLI + runExtraction() programmatic API
│   ├── diff.ts                     the diff CLI
│   ├── translate.ts                the Ollama translation CLI
│   └── lib/
│       └── ui.ts                   Spinner, StatusFooter, JsonPretty, multilineInput, color helpers
├── bin/
│   └── translation-extractor.mjs   bin wrapper for `yarn link`
├── prompt/
│   └── translation-prompt.md       prompt template used by yarn translate
├── data/
│   └── languages.json              ISO-coded language list for the translate picker
├── docs/
│   └── plans/                      design docs
├── output/                         generated extractor JSONs (gitignored)
├── logs/                           per-run extractor logs (gitignored)
├── diff-output/                    per-run diff results (gitignored)
├── translate-output/               per-run translation results (gitignored)
└── resources/                      input translation files (gitignored by convention)
```

The three CLIs share `runExtraction()` exported from `index.ts`. `src/lib/ui.ts` is a self-contained terminal-UI primitives module that doesn't depend on the extractor — any future script can use its spinner, sticky footer, streaming JSON pretty-printer, or multi-line paste helper.

### Programmatic API

```ts
import { runExtraction } from "translation-extractor";

const result = await runExtraction({
    src: "/path/to/your/app/src",
    includeDynamic: true,
    includeMissing: true,
    debug: false,
});

console.log(result.entries);      // Array<[key, value]>, sorted
console.log(result.conflicts);    // Array<Conflict>
console.log(result.keys);         // number
```

### Adding a new extraction pattern

1. Identify the AST shape (use [AST Explorer](https://astexplorer.net/) with `@babel/parser`).
2. Add a visitor in `extractFromFile()` in `src/index.ts`.
3. Add a row to the patterns table in this README + an example to `docs/plans/01-translation-extractor.plan.md`.

---

## Roadmap

- [ ] Watch mode (`--watch`)
- [ ] Strict mode that requires `t` to be destructured from `useTranslation()`
- [ ] ICU plural/select parsing
- [ ] Glob-pattern excludes via `--exclude`
- [ ] Optional `params={{…}}` extraction so the diff can flag missing interpolation placeholders
- [ ] CI mode that posts a markdown summary of the diff (for PR comments)
- [ ] Publish to npm

If you want any of these, [open an issue](#) or PR.

---

## Contributing

PRs welcome. Please:

1. Run `yarn extract -- --src ./src` on your own codebase first to confirm the change doesn't regress accuracy.
2. Add or update the relevant plan doc in `docs/plans/`.
3. Match the existing TypeScript style (no comments unless the why is non-obvious; explicit types where they help readers).

---

## License

TBD — will be set before first public release. Likely MIT or Apache 2.0.
