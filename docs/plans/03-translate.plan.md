# Translation (Ollama) — Plan

Interactive script that takes already-extracted English translation keys and translates them into selected target languages via a local Ollama instance. Output is a multi-language JSON file consumable by any i18n tooling.

> **Status:** implemented. See `src/translate.ts`, `prompt/translation-prompt.md`, and `src/lib/ui.ts`. This plan documents the design decisions made during implementation.

---

## Approach

**Lightweight single-file CLI** that imports the extractor's programmatic API (`runExtraction` — currently unused but available for future "extract → translate" composition) and shares the project's color / log / timestamp helpers.

- Main file: `src/translate.ts`
- Run via `yarn translate` or `npx tsx src/translate.ts`
- Reuses the [01](./01-translation-extractor.plan.md) extractor's color and log infrastructure
- Composable with [02](./02-translation-diff.plan.md): the natural pipeline is `extract → diff → translate`

---

## Run modes

Interactive only for the MVP. CLI flags (`--src --langs --model`) can be added later, mirroring how we did it for `yarn diff`.

```bash
yarn translate
```

---

## Workflow

### [Step 1/3] Input

A single inquirer `select` prompt offers three modes:

1. **Pick from recent** — top 5 `diff-output/*/missing_in_resource.json` files, sorted by mtime descending. Each entry shows the relative path, the key count, and a human age label (`5m ago`, `2h ago`, …).
2. **Paste a JSON file path** — free-form text input, validated (file must exist, end in `.json`, parse cleanly). Loops on invalid input.
3. **Paste content inline (multi-line)** — uses the `multilineInput` helper from `src/lib/ui.ts` (bracketed paste + Shift+Enter newline support).

The selected content is parsed by `parseEnglishKeyMap()`, which auto-detects:
- Extractor-shape `{ "en": { key: value } }` → use the `en` slice
- Flat `{ key: value }` → use as-is

Anything else throws a clear error. The source language is **always `en`** for now — pickable can come later.

### [Step 2/3] Target languages

- Load `data/languages.json` and filter to `active: true` (and exclude `en` since it's the fixed source).
- Sort alphabetically by name.
- Show inquirer `checkbox` (searchable multi-select) with each row formatted as:
  ```
  <code padded to 8>  <Name>  (<Native name>)
  ```
- `required: true` — must pick at least one.

### [Step 3/3] Model

- Show a `Spinner` while fetching `GET {OLLAMA_URL}/api/tags` (15s timeout, fail loud if no models).
- Display the model list via inquirer `select`.

---

## Ollama integration

| Env var | Default | Purpose |
|---|---|---|
| `OLLAMA_URL` | `http://172.25.80.1:11434` | Base URL (matches simplelocalize's convention) |
| `OLLAMA_TIMEOUT_MS` | `1800000` (30 min) | Total time budget per request |

The streaming call (`POST /api/generate`) uses:

```json
{
  "model": "<picked>",
  "prompt": "<rendered>",
  "stream": true,
  "format": "json",
  "think": true,
  "options": { "temperature": 0.2 }
}
```

The streaming loop tracks two phases — `thinking` (model's chain-of-thought, dim-styled in the terminal) and `response` (the JSON itself, reflowed live via `JsonPretty`). A `StatusFooter` redraws a one-line status with elapsed time, token count, token rate, and KB streamed, 150 ms tick. Phase boundaries are signaled with cyan/green headers.

When `evt.done` arrives, the script captures Ollama's reported metrics:
- `prompt_eval_count` / `eval_count` — token counts
- `prompt_eval_duration` / `eval_duration` / `load_duration` / `total_duration` — nanosecond durations, converted to ms

---

## Prompt template

Lives at `prompt/translation-prompt.md`. Two placeholders that the script substitutes at runtime:

| Placeholder | Replaced with |
|---|---|
| `LANGUAGES TO PRODUCE` | A markdown bullet list of target languages, e.g.<br>`- en = English (source — copy values verbatim)`<br>`- fr = French (Français)`<br>`- bn = Bangla (বাংলা)` |
| `PASTE CONTENT HERE` | `JSON.stringify({ "en": <keyMap> }, null, 2)` |

The template instructs the model to:

- Output valid JSON only (no markdown, no fences, no explanation).
- Emit one top-level object per language, with the source `en` first, then each requested target.
- **Keep the exact same key set in every language object** (no add / remove / invent).
- Preserve placeholders verbatim — `{date}`, `{{name}}`, `%s`, `:id`, HTML tags, `${slug}` template-literal expressions, etc.
- Pass through `"__missing_default__"` and `""` unchanged across all languages.
- Use UI-friendly natural translations, not literal ones; match per-language capitalization conventions.

---

## Output

```
translate-output/{timestamp}/
  ├── translation.json
  └── {timestamp}_translate.log
```

Both written under a per-run timestamped directory so old runs aren't overwritten.

### JSON shape

```json
{
  "en": { "common.back": "Back",   "common.cart": "Cart"   },
  "fr": { "common.back": "Retour", "common.cart": "Panier" },
  "ar": { "common.back": "رجوع",   "common.cart": "عربة"   }
}
```

- **Top-level order**: `en` first, then target languages in the order the user picked.
- **Inside each language**: keys sorted alphabetically (deterministic).
- **Hardening**: the writer goes through `sortedLangBundle()`, which iterates the expected key set and copies values from the model's response — guaranteeing every language has every expected key (missing keys appear as `""`, never absent).

### Log

ANSI-stripped plain text. Captures the full console output via the shared `setupLogTee` helper.

---

## Validation

After parsing the model's JSON response, `validateTranslation()` checks:

1. Every expected language is present at the top level.
2. Within each language, every expected key is present (and warns about extras).

Warnings are printed in yellow to the console (and the log) under a `⚠ Validation warnings:` block. The output JSON is still written — defensive normalization through `sortedLangBundle()` means even partial responses produce a usable file.

If validation passes cleanly, a single green `✓ Validation passed` line is printed instead.

---

## UI primitives (ported from simplelocalize)

`src/lib/ui.ts` is a self-contained module containing:

| Export | Source | Use |
|---|---|---|
| `Spinner` | adapted | Braille-frame spinner with elapsed timer; `succeed()` / `fail()` / `stop()` |
| `StatusFooter` | adapted | Sticky single-line status footer that survives streaming content |
| `JsonPretty` | adapted | Incremental JSON pretty-printer; reflows flat streaming JSON into multi-line as tokens arrive |
| `multilineInput` | adapted | Bracketed-paste + Shift+Enter multi-line prompt; cleans up terminal modes on exit so a following inquirer `(Y/n)` prompt isn't broken |
| `formatError` | adapted | Pretty-prints `Error.cause` chains |
| `C`, `CLR_LINE`, `rule`, `fmtMs`, `NO_COLOR` | adapted | Color helpers and formatters |

`src/lib/ui.ts` does **not** import from `src/index.ts` — it's a portable terminal UI lib that future scripts can use without dragging in the extractor.

The two color systems (the `c` / `ansi` exports from `index.ts`, and the `C` export from `lib/ui.ts`) coexist intentionally — they share semantics but each module's color helper is self-contained.

---

## Output directory layout (typical run)

```
translate-output/
└── 25_may_04_25_22pm/
    ├── translation.json
    └── 25_may_04_25_22pm_translate.log
```

`translate-output/` is gitignored alongside `output/`, `logs/`, and `diff-output/`.

---

## Implementation order (executed)

1. Add `@inquirer/prompts` devDependency
2. Port simplelocalize's UI helpers into `src/lib/ui.ts` (self-contained)
3. Write `prompt/translation-prompt.md` (adapted from simplelocalize, dynamic language list)
4. Build `src/translate.ts`:
   - Recent-files scanner (`diff-output/*/missing_in_resource.json`)
   - Three input modes (recent / path / inline)
   - Language picker (filter from `data/languages.json`)
   - Ollama model picker (`GET /api/tags`)
   - Ollama streaming call with progress
   - Output writer with per-run timestamped dir
5. Add `yarn translate` script + `translate-output/` to `.gitignore`
6. Smoke-test
7. This plan + README

---

## Out of scope (for now)

- **Per-key resume / state files** — single-shot for now (each run is self-contained)
- **Custom source language** — assumed `en` (matches our extractor / diff outputs)
- **Per-language batching** — single Ollama call for the whole input; large inputs (>200 keys × >5 langs) may need chunking later
- **Quality scoring / auto-retry on partial JSON** — model failures land in the validation warnings; user re-runs
- **Non-interactive mode** (`--src --langs --model` flags) — like `yarn diff` has; can be added later mirroring that pattern
- **Streaming write to disk** — output JSON is written only after the full response parses successfully
- **Multi-pass refinement** — e.g. translating, then asking the model to review and improve; single-pass for the MVP
- **Translation memory / caching** — every run starts from scratch

---

## Acceptance examples

### Example A — recent diff output

```bash
$ yarn translate
[Step 1/3] Input
  Recent missing_in_resource.json files:
  ▸ diff-output/25_may_03_20_31pm/missing_in_resource.json  (186 keys, 1h ago)
    diff-output/25_may_03_03_46pm/missing_in_resource.json  (100 keys, 1h ago)
    ...

[Step 2/3] Target languages
  ☑ ar — Arabic (العربية)
  ☑ bn — Bangla (বাংলা)
  ☑ fr — French (Français)
  ...

[Step 3/3] Model
  ▸ gemma4:31b
    gemma4:latest

Translation Generator
  Model    : gemma4:31b @ http://172.25.80.1:11434
  Input    : /…/diff-output/25_may_03_20_31pm/missing_in_resource.json
  Keys     : 186
  Languages: 4 (en, ar, bn, fr)
  Output   : translate-output/25_may_04_30_15pm

Connecting to Ollama (gemma4:31b @ http://172.25.80.1:11434)
✓ Connected (1.2s)

Thinking Process:
  …
...done thinking. (12.4s, 248 tok)

Response:
  {
    "en": {
      ...
    },
    ...
  }

✓ Done in 87.3s total
  ...timings, tokens, output paths...
  ✓ Validation passed (all languages have all keys)
```

### Example B — paste inline

Same as Example A but user picks "Paste content inline" at Step 1. The `multilineInput` modal appears with hints; user pastes their JSON (multi-line preserved via bracketed paste), Enter submits.

### Example C — fresh JSON file path

User picks "Paste a JSON file path", types/pastes a path. Input is validated (exists, .json, parses); loops on errors until a valid file is provided.
