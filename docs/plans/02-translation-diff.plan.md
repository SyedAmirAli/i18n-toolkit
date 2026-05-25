# Translation Diff — Plan

A companion to the extractor that compares extracted keys against an existing translation resource file and reports what's missing in either direction.

---

## Approach

**Lightweight single-file script** that imports `runExtraction()` from the extractor's programmatic API. Lives alongside `src/index.ts` as `src/diff.ts`.

- Interactive prompts by default (`yarn diff`)
- Scriptable via CLI flags (`yarn diff -- --src … --resource …`) for CI / automation
- Per-run timestamped output directory; never overwrites previous results

---

## Run modes

### Interactive

```bash
yarn diff
```

Two prompts:

```
[1/2] Webapp source
  Paste a path. Accepts either:
    - a directory  (will run the extractor live)
    - a JSON file  (will use directly, must be extractor-shaped)
  >

[2/2] Resource file
  Paste a JSON file path (flat or language-wrapped):
  >
```

Each prompt loops on invalid input with a clear error message. Paths can be pasted with surrounding quotes (single, double, or backtick) — they're stripped automatically.

### Scriptable

```bash
yarn diff -- \
  --src /path/to/app/src \
  --resource /path/to/translations.json
```

Either flag may be omitted; the script falls back to a prompt for whichever is missing.

---

## Source kinds

`--src` (or the first prompt) accepts **either**:

| Kind | Behavior |
|---|---|
| **Directory** | Detected via `fs.stat().isDirectory()`. Calls `runExtraction({ src })` in-process and uses the result. No subprocess; same code path as `yarn extract`. |
| **JSON file** | Detected via `.json` extension and `fs.stat().isFile()`. Loads the JSON and uses it directly. Must be in the same shape the extractor emits — either flat `{ key: value, … }` or language-wrapped `{ "en": { … } }`. |

The same kind-detection logic applies to the resource file (always must be a `.json` file).

---

## Resource file format

Auto-detected:

- **Language-wrapped** — all top-level values are objects. Treated as `{ <lang>: { key: value, … }, … }`. Picks the `en` slice. The available languages and the picked language are logged.
- **Flat** — top-level values are strings. Used as-is.

If language-wrapped and the `en` key is missing, the script fails with a clear error listing the available languages.

---

## Diff rules

For each key:

| Extractor value | Resource value | Result |
|---|---|---|
| `"text"` | `"text"` | match — no diff entry |
| `"text"` | absent | → `missing_in_resource.json` |
| `"text"` | `""` (empty) | → `missing_in_resource.json`; empty resource key listed in log |
| absent | `"text"` | → `missing_in_extractor.json` |
| absent | `""` | match — both effectively missing |
| `"__dynamic__"` | anything | skipped entirely; dynamic count logged |
| `"__missing_default__"` | absent | → `missing_in_resource.json` with the sentinel as value (signals you need to fix both code AND resource) |
| `""` (empty) | anything | treated as if extractor doesn't have the key; logged |

Comparison is **exact string match** on keys (case-sensitive, no whitespace normalization).

---

## Output layout

Per run:

```
diff-output/{timestamp}/
  ├── missing_in_resource.json    (extractor has, resource doesn't)
  ├── missing_in_extractor.json   (resource has, extractor doesn't)
  └── {timestamp}_translation_diff.log
```

Where `{timestamp}` matches the extractor's format: `DD_mon_HH_MM_SS{am|pm}` (e.g. `10_may_11_52_30pm`).

Each run creates a new directory — old runs are never overwritten or cleaned automatically. (The whole `diff-output/` directory is gitignored.)

### JSON shape

Both diff files match the extractor's output format:

```json
{
    "en": {
        "common.adding": "Adding...",
        "screens.auth.error.retry": "Retry"
    }
}
```

Keys sorted alphabetically. Single `"en"` wrapper so the output drops directly into translation tooling.

### Log file

Plain text (ANSI stripped). Contains:

- Run header (start time, source path, resource path)
- Empty-value key list (if any)
- Dynamic-skipped count
- Final summary block

Absolute paths throughout — clickable in IDEs / `gf` / terminal hyperlinks.

---

## Architecture

```
src/
├── index.ts                  the extractor CLI + runExtraction() programmatic API
└── diff.ts                   the diff CLI; imports from ./index.js
```

Shared between the two scripts (exported by `index.ts`):

- `runExtraction(opts) → ExtractionRunResult` — pure async function, no file I/O
- `formatTimestamp(date) → string`
- `setupLogTee(stream) → LogTee` (with `teardown()` and `dual()` methods)
- `c`, `ansi` — color helpers
- `DYNAMIC`, `MISSING` — sentinel value constants
- Type exports: `Location`, `Entry`, `Conflict`, `LogTee`, `ExtractionRunOptions`, `ExtractionRunResult`

`index.ts` gates its CLI's `main()` behind an entry-point check (`import.meta.url === file://${process.argv[1]}`), so `diff.ts` can import without triggering extraction.

---

## Implementation details

### Path resolution

`cleanPath(raw)`:
- Trims whitespace
- Strips a single layer of surrounding quotes (`"`, `'`, or `` ` ``)
- Resolves with `path.resolve()` against CWD

`resolveSourcePath(p)` and `resolveResourcePath(p)`:
- Stat the path
- For source: dir → directory mode; `.json` file → JSON mode
- For resource: `.json` file only
- Return `{ kind, absPath }` on success, `{ error }` on failure (so prompt loops can re-prompt cleanly)

### Key set construction

```ts
const extractorPresent = new Set<string>();
for (const [k, v] of extractorEntries) {
    if (v === DYNAMIC) continue;   // skip
    if (v === "") continue;        // empty = not present
    extractorPresent.add(k);
}

const resourcePresent = new Set<string>();
for (const [k, v] of resourceEntries) {
    if (v === "") continue;        // empty = not present
    resourcePresent.add(k);
}
```

Then:
- `missing_in_resource = extractorPresent − resourcePresent`
- `missing_in_extractor = resourcePresent − extractorPresent`

### Output writing

For each diff file:
1. Sort keys alphabetically
2. Wrap in `{ "en": { … } }`
3. `JSON.stringify(…, null, 2) + "\n"` (newline-terminated for POSIX-friendliness)

---

## CLI flags

| Flag | Default | Behavior |
|---|---|---|
| `--src <path>` | _(prompt)_ | Directory OR JSON file path |
| `--resource <path>` | _(prompt)_ | Resource JSON file path |

Unknown flags print a warning but don't abort.

---

## Console output (summary block)

```
Extractor keys       : 1023
Resource keys        : 1993
Extractor conflicts  : 40       ← only shown if > 0 and extraction was run
Dynamic skipped      : 101
Missing in resource  : 100   (in extractor, not in resource)
Missing in extractor : 1169  (in resource, not in extractor)
Output dir           : diff-output/25_may_03_00_13pm
  ├─ missing_in_resource.json
  ├─ missing_in_extractor.json
  └─ 25_may_03_00_13pm_translation_diff.log
```

Labels right-padded to the longest label so colons line up (same approach as the extractor's stats block).

---

## Out of scope

- Doesn't write or modify either input file.
- Doesn't propose a merge or auto-fix.
- Doesn't compare across multiple languages — only `en`.
- Doesn't normalize keys (case, whitespace, prefix stripping).
- Doesn't watch for changes — single-shot only.

---

## Acceptance examples

### Example A — fresh extraction + diff

```bash
$ yarn diff -- --src ../webapp/src --resource ./resources/translations.json
```

Expected behavior:
1. Runs extraction in-process → ~1s for a 500-file webapp
2. Loads resource JSON, picks `en` slice (logs available langs)
3. Writes 3 files into `diff-output/{timestamp}/`
4. Prints summary block

### Example B — diff using a pre-extracted JSON

```bash
$ yarn diff -- --src ./output/25_may_03_01_34pm_translation_extractor.json --resource ./resources/translations.json
```

Expected behavior: same as above, but skips the extraction step. Results should be **identical** to Example A if the JSON file is a recent extraction of the same source tree.

### Example C — interactive mode

```bash
$ yarn diff
[1/2] Webapp source
  > /path/to/webapp/src   ← user paste

[2/2] Resource file
  > /path/to/translations.json   ← user paste

[…same diff + output as above…]
```
