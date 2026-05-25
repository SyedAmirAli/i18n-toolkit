# translation-extractor

AST-based scanner that finds every translation key + default value in a React/Next.js project and writes them to a single JSON file. Point it at any project's `src/` directory.

## What it extracts

| Source pattern | Extracted |
|---|---|
| `t("k", { __default__: "v" })` | `{ "k": "v" }` |
| `t("k") \|\| "fallback"` | `{ "k": "fallback" }` |
| `t("k")` (no fallback) | `{ "k": "__missing_default__" }` |
| `<Trans localKey="k">Text</Trans>` | `{ "k": "Text" }` |
| `<Trans localKey="x">Hello <strong>world</strong></Trans>` | `{ "x": "Hello <strong>world</strong>" }` |
| `` <Trans localKey={`a.${slug}.n`}>{name}</Trans> `` | `` { "a.${slug}.n": "__dynamic__" } `` |

Matches **any JSX element with a `localKey` or `localeKey` attribute** (so `<Trans>`, `<TransHtml>`, `<TransText>`, or any custom component using either spelling). For `t(...)` it matches any bare `t` identifier — assumed to be the translation function.

Output is sorted alphabetically and deterministic across runs.

## Install

```bash
cd translation-extractor
yarn install
```

## Usage

### From within this folder

```bash
# Default — scans current dir, writes ./translations.generated.json
yarn extract

# Scan another project, write to a chosen path
yarn extract -- --src /path/to/some-app/src --out /path/to/some-app/translations.generated.json --lang en
```

The `--` after `yarn extract` is **required** so yarn forwards flags to the script instead of consuming them itself.

### Direct invocation with tsx

```bash
npx tsx src/index.ts --src /path/to/some-app/src --out ./out.json --lang en
```

### Global command (optional)

After `yarn install` inside the folder, you can link the bin globally:

```bash
yarn link
# now from anywhere:
translation-extractor --src /path/to/some-app/src --out ./out.json --lang en
```

## Options

| Flag | Default | Behavior |
|---|---|---|
| `--src <path>` | `.` | Root directory to scan |
| `--out <path>` | _(auto)_ | Explicit output JSON file (overrides `--output-dir`) |
| `--output-dir <path>` | `./output` | Directory for auto-named output JSON |
| `--log-dir <path>` | `./logs` | Directory for the per-run log file |
| `--no-log` | `false` | Disable writing the per-run log |
| `--lang <code>` | `en` | Top-level language key in output |
| `--include-dynamic <bool>` | `true` | Emit dynamic keys with `"__dynamic__"` value |
| `--include-missing <bool>` | `true` | Emit `"__missing_default__"` when no fallback found |
| `--fail-on-conflict <bool>` | `false` | Exit code 1 if any duplicate key disagrees |
| `--pretty <bool>` | `true` | Pretty-print output JSON |
| `--debug <bool>` | `false` | Verbose per-file logs; also parse files >1 MB |
| `--help` | | Print help and exit |

Boolean flags accept `--flag`, `--flag=true`, `--flag false`, `--flag=no`, etc.

### Auto-naming and logs

When `--out` is **not** given, output goes to:
```
<output-dir>/{timestamp}_translation_extractor.json
```

Every run also writes a full log (unless `--no-log`) capturing stats, conflicts, and warnings:
```
<log-dir>/{timestamp}_translation_extractor.log
```

Timestamp format: `DD_mon_HH_MM_SS{am|pm}` in local time — e.g. `10_may_11_52_30pm`.

Both directories are created on demand and are relative to the current working directory.

### Colored output

Console output uses ANSI colors when stdout is a TTY:

- **dim** labels (`Scanned:`, `Parsed:`, …) so values pop
- **bold** numeric values
- **green** for "ok" tokens (`kept:`, `[parsed]`, zero conflicts)
- **yellow** for warnings (`seen:`, `Skipped`, conflict count > 0, `[stat-error]`)
- **red** for errors (`CONFLICT`, `[parse-error]`, `[fatal]`)
- **cyan** for filesystem paths
- **bold magenta** for translation keys in the conflict report

Auto-disabled when piping to a file, in CI, or when `NO_COLOR=1` is set:

```bash
NO_COLOR=1 yarn extract -- --src ./src
```

Log files always strip ANSI codes — they stay plain text and grep-friendly.

## Output format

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

## Conflicts

When the same key is used in multiple places with **different** default values, the script:
1. **Keeps the first** discovered value.
2. Logs a `CONFLICT` warning to stderr with both file:line locations.
3. Continues — unless `--fail-on-conflict` is set, in which case it exits 1 after writing output.

Example:
```
CONFLICT  common.close
  kept:  "Close"    (src/components/RefundModal.tsx:191)
  seen:  "Fermer"   (src/components/StoryModal.tsx:100)
```

These usually reflect real translation hygiene bugs in the scanned codebase — fix them at the source.

## Scope

Files scanned: `**/*.{ts,tsx,js,jsx}`
Ignored: `node_modules`, `.git`, `.next`, `dist`, `build`, `coverage`, `public`, `vendor`, `**/*.generated.*`
Files larger than 1 MB are skipped unless `--debug` is set.

## Diff against a translation resource

A companion script (`yarn diff`) compares the extractor's keys against an existing translation resource JSON and emits two diff files.

### What it produces

For each run:

```
diff-output/{timestamp}/
  ├── missing_in_resource.json    keys in extractor, not in resource (new keys to translate)
  ├── missing_in_extractor.json   keys in resource, not in extractor (orphaned translations)
  └── {timestamp}_translation_diff.log
```

Both JSON files use the same `{ "en": { ... } }` shape as the extractor output, sorted alphabetically.

### Usage

Interactive (prompts for both paths):

```bash
yarn diff
```

Non-interactive (scriptable):

```bash
yarn diff -- \
  --src /path/to/webapp/src \
  --resource /path/to/translations.json
```

`--src` accepts either:
- a **directory** — runs the extractor in-process against it
- a **JSON file** — uses it directly (must be in `{ "en": { key: value } }` shape, like an extractor output)

`--resource` is a JSON file. Auto-detects:
- **Language-wrapped** format (e.g. `{ "en": { ... }, "fr": { ... } }`) — picks the `en` slice
- **Flat** format (`{ key: value, ... }`) — uses as-is

### Diff rules

| Extractor value | Resource value | Behavior |
|---|---|---|
| `"text"` | `"text"` | match — no diff |
| `"text"` | absent | → `missing_in_resource.json` |
| `"text"` | `""` (empty) | → `missing_in_resource.json`; empty key listed in log |
| absent | `"text"` | → `missing_in_extractor.json` |
| `"__dynamic__"` | anything | skipped entirely; total count logged |
| `"__missing_default__"` | absent | → `missing_in_resource.json` with that sentinel as the value (signals you need to fix both code and resource) |

### Example run

```
$ yarn diff -- --src ../webapp/src --resource ./resources/AcusoloMobileApp-740aa9.json

[1/2] Webapp source                  (or skipped if --src is given)
[2/2] Resource file                  (or skipped if --resource is given)

Loading resource: /.../AcusoloMobileApp-740aa9.json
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
```

The log file uses absolute paths so locations remain clickable when opened later.

## What it doesn't do

- Doesn't extract `params={{...}}` — only keys and defaults.
- Doesn't track `useTranslation()` imports — matches `t(...)` by identifier name only.
- Doesn't parse ICU plurals/selects.
- Doesn't watch for changes — single-shot only.
- Doesn't write to the source files — only the `--out` JSON.

See [TRANS_KEY_EXTRACTOR.plan.md](../webapp/.claude/TRANS_KEY_EXTRACTOR.plan.md) for the full design spec.
