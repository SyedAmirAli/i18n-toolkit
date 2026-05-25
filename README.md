# translation-extractor

AST-based CLI to extract translation keys from a React / Next.js project, diff them against translation resource files, and translate the missing ones via a local Ollama instance.

## Install

```bash
yarn install
```

Requires Node ≥ 20. For `yarn translate` you also need a running Ollama instance.

## Commands

| Command | Purpose |
|---|---|
| `yarn extract` | Scan source for translation keys |
| `yarn diff` | Compare extracted keys against a translation file |
| `yarn translate` | Translate missing keys via Ollama |

---

## `yarn extract`

```bash
yarn extract -- --src /path/to/your/app/src
```

Output: `output/{timestamp}_translation_extractor.json` — sorted, deterministic.

**What it matches** (all AST-based, no regex):

| Source | → |
|---|---|
| `t("k", { __default__: "v" })` | `{ "k": "v" }` |
| `t("k") \|\| "fallback"` | `{ "k": "fallback" }` |
| `t("k")` | `{ "k": "__missing_default__" }` |
| `<Trans localKey="k">Default</Trans>` | `{ "k": "Default" }` |
| `<X localKey={\`a.${slug}.b\`}>{name}</X>` | `` { "a.${slug}.b": "__dynamic__" } `` |

**Key options:**

```
--src <path>             root to scan (default ".")
--out <path>             explicit output file (overrides --output-dir)
--output-dir <path>      default ./output
--log-dir <path>         default ./logs
--lang <code>            top-level language key (default "en")
--fail-on-conflict       exit 1 if any key has conflicting defaults
--help                   full options list
```

---

## `yarn diff`

```bash
# Scriptable
yarn diff -- --src /path/to/app/src --resource ./translations.json

# Interactive
yarn diff
```

`--src` accepts either a directory (runs extraction in-process) or a previously-extracted JSON file.
`--resource` auto-detects flat `{ key: value }` vs language-wrapped `{ "en": { … } }` and picks the `en` slice.

**Output:** `diff-output/{timestamp}/`

| File | What's in it |
|---|---|
| `missing_in_resource.json` | Keys present in code, missing from resource — **translate these** |
| `missing_in_extractor.json` | Keys present in resource, no longer in code — orphans |
| `{timestamp}_translation_diff.log` | Run log with absolute paths |

`"__dynamic__"` keys are skipped from comparison. Empty `""` values in either side are treated as missing.

---

## `yarn translate`

```bash
yarn translate
```

Interactive. Three steps:

1. **Input** — pick a recent `missing_in_resource.json`, paste a path, or paste content inline.
2. **Target languages** — searchable multi-select from `data/languages.json`. The source (`en`) is shown at the top, pinned and disabled.
3. **Model** — pick from your local Ollama's installed models.

The Ollama call streams with live thinking + response phases and a sticky status footer (elapsed / tokens / KB).

**Output:** `translate-output/{timestamp}/translation.json`

```json
{
  "en": { "common.back": "Back",   "common.cart": "Cart"   },
  "fr": { "common.back": "Retour", "common.cart": "Panier" },
  "ar": { "common.back": "رجوع",   "common.cart": "عربة"   }
}
```

**Env vars:**

```
OLLAMA_URL           default http://172.25.80.1:11434
OLLAMA_TIMEOUT_MS    default 1800000 (30 min)
NO_COLOR             disable ANSI colors
```

---

## Pipeline

The three commands compose:

```
your-app/src/  ──yarn extract──▶  output/…json
                                       │
                                       ▼
   resource.json  ──yarn diff──▶  diff-output/…/missing_in_resource.json
                                                       │
                                                       ▼
                                          yarn translate ──▶ translate-output/…/translation.json
```

Drop the final `translation.json` back into your app's translation resource and the cycle closes.

---

## Project structure

```
src/
├── index.ts         extractor CLI + runExtraction() programmatic API
├── diff.ts          diff CLI
├── translate.ts     translate CLI
└── lib/
    └── ui.ts        Spinner, StatusFooter, JsonPretty, multilineInput, color helpers
prompt/              prompt template used by yarn translate
data/                language list used by yarn translate
docs/plans/          design docs (one per command)
```

Generated output dirs (gitignored): `output/`, `logs/`, `diff-output/`, `translate-output/`.

---

## Design docs

See [`docs/plans/`](./docs/plans/) for the full design behind each command.

| Plan | Command |
|---|---|
| [01-translation-extractor.plan.md](./docs/plans/01-translation-extractor.plan.md) | `yarn extract` |
| [02-translation-diff.plan.md](./docs/plans/02-translation-diff.plan.md) | `yarn diff` |
| [03-translate.plan.md](./docs/plans/03-translate.plan.md) | `yarn translate` |
| [04-translate-quality.plan.md](./docs/plans/04-translate-quality.plan.md) | `yarn translate` quality detection (planned) |
