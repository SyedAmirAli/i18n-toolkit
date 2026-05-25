# Translation Key Extractor — Plan

A single-file TypeScript module that scans a React/Next.js project and extracts translation keys + default values into a JSON file. Accuracy first, performance second. AST-based (no regex).

> **Status:** implemented. See `src/index.ts`. This plan documents the design decisions made during implementation.

---

## Approach

**Lightweight TypeScript module** — runnable as a CLI, importable as a programmatic API. No build step required; runs directly via `tsx`.

- Main file: `src/index.ts`
- Run via `yarn extract` (script in `package.json`) or `npx tsx src/index.ts`
- Devtool only — never bundled into the apps it scans.

### Example invocation

```bash
yarn extract -- --src /path/to/your/app/src
# or
npx tsx src/index.ts --src /path/to/your/app/src --out ./out.json --lang en
```

---

## Dependencies (devDependencies)

Install via `yarn add -D`:

- `@babel/parser`
- `@babel/traverse`
- `@babel/types`
- `@types/babel__traverse`
- `fast-glob`
- `tsx` (if not already present)

No `@babel/generator` — JSX serialization is done by hand (simple enough, and avoids another ESM-default gotcha).

---

## CLI flags

| Flag | Default | Behavior |
|---|---|---|
| `--src` | `.` | Root directory to scan |
| `--out` | `translations.generated.json` | Output file path |
| `--lang` | `en` | Top-level key in output JSON |
| `--include-dynamic` | `true` | Emit dynamic-key entries (value `"__dynamic__"`) |
| `--include-missing` | `true` | Emit `"__missing_default__"` for keys with no fallback |
| `--fail-on-conflict` | `false` | Exit with code 1 on any conflicting duplicate key |
| `--pretty` | `true` | Pretty-print output JSON (2-space indent) |
| `--debug` | `false` | Verbose per-file logs; also parse files >1 MB |

---

## File discovery

- Globs: `**/*.{ts,tsx,js,jsx}`
- Ignores:
  - `node_modules`
  - `.git`
  - `.next`
  - `dist`
  - `build`
  - `coverage`
  - `public`
  - `vendor`
  - `**/*.generated.*` (don't re-ingest the script's own output)
- Skip files larger than 1 MB unless `--debug`
- Read files concurrently, capped at `os.cpus().length`

---

## Babel parser config

```ts
parse(code, {
  sourceType: "unambiguous",
  plugins: [
    "typescript",
    "jsx",
    "decorators-legacy",
    "classProperties",
    "objectRestSpread",
    "optionalChaining",
    "nullishCoalescingOperator",
  ],
});
```

### ESM/CJS interop for `@babel/traverse`

`tsx` runs as ESM; `@babel/traverse` is CJS with a default export quirk:

```ts
import _traverse from "@babel/traverse";
const traverse = (_traverse as unknown as { default?: typeof _traverse }).default ?? _traverse;
```

---

## Extraction patterns

### Function-call form: `t(...)`

Heuristic match — `t` is an `Identifier` (not a `MemberExpression`), and the first argument is a `StringLiteral` or `TemplateLiteral`. This project has no other unrelated `t` function, so heuristic is safe; no `useTranslation` import tracking is performed.

| Source | Extracted |
|---|---|
| `t("k", { __default__: "v" })` | `{ "k": "v" }` |
| `t("k") \|\| "v"` | `{ "k": "v" }` |
| `t("k")` (alone, no fallback) | `{ "k": "__missing_default__" }` |
| `t("k", { __default__: someVar })` | `{ "k": "__dynamic__" }` |
| `` t(`a.${slug}.n`) `` | `` { "a.${slug}.n": "__dynamic__" } `` |
| `` t(`a.${slug}.n`, { __default__: "v" }) `` | `` { "a.${slug}.n": "__dynamic__" } `` (key is dynamic → value forced to `__dynamic__`) |

**The `t("k") || "fallback"` case is handled in a `LogicalExpression` visitor.** A `Set<CallExpression>` of already-handled call nodes is shared with the `CallExpression` visitor so the inner `t()` is not also emitted as `__missing_default__`. This avoids double-emit and avoids missing the fallback.

### JSX form: any element with a `localKey` attribute

Matches `<Trans>`, `<TransHtml>`, `<TransText>`, and any future component using the same prop name.

| Source | Extracted |
|---|---|
| `<Trans localKey="common.back">Back</Trans>` | `{ "common.back": "Back" }` |
| `<Trans localKey={\`a.${slug}.n\`}>{name}</Trans>` | `` { "a.${slug}.n": "__dynamic__" } `` |
| `<Trans localKey="x">Hello <strong>world</strong></Trans>` | `{ "x": "Hello <strong>world</strong>" }` |
| `<Trans localKey="x">{"Literal"}</Trans>` | `{ "x": "Literal" }` |
| `<Trans localKey="x">{name}</Trans>` | `{ "x": "__dynamic__" }` |
| `<Trans localKey="x"></Trans>` (empty/whitespace only) | `{ "x": "__missing_default__" }` |

---

## Template-literal key reconstruction

| Expression inside `${...}` | Output |
|---|---|
| `Identifier` (`${slug}`) | `${slug}` (verbatim) |
| Simple `MemberExpression` (`${question.slug}`, `${a.b.c}`) | `${question.slug}` (verbatim) |
| Anything else (calls, conditionals, etc.) | `${__expr__}` |

Whenever the key contains any `${...}` segment, the value is forced to `"__dynamic__"` regardless of what the default would have been.

---

## JSX children rules

Walked left-to-right, producing a serialized string. If any child resolves to "dynamic", the whole result is `"__dynamic__"`.

| Child node | Handling |
|---|---|
| `JSXText` | Decode HTML entities, normalize whitespace (collapse runs to single space, trim leading/trailing). If purely whitespace and it's the only child → empty (→ `__missing_default__`). |
| `JSXExpressionContainer` with `StringLiteral` or `TemplateLiteral` of only static quasis | Use the string value. |
| `JSXExpressionContainer` with any other expression | Mark dynamic. |
| Nested `JSXElement` | Serialize as `<tagName attr="val">…children…</tagName>` (or self-closing `<tagName />` if no children). Recurse children. Only `StringLiteral`-valued attributes are serialized; if any attribute value is non-static → mark dynamic. |
| `JSXFragment` | Serialize children directly, no wrapping tag. |
| Comments | Ignored. |

Whitespace normalization: collapse internal runs of whitespace to a single space; trim outer whitespace.

---

## Duplicate handling

- Same key + same value → silently deduped.
- Same key + different value → keep **first** discovered value. Print conflict warning:
  ```
  CONFLICT  common.back
    kept:  "Back"            (src/components/x.tsx:42)
    seen:  "Go back"         (src/components/y.tsx:17)
  ```
- Internally track `{ key, firstValue, firstLocation, newValue, newLocation }` for all conflicts.
- If `--fail-on-conflict` and any conflicts exist → exit code 1 after writing output.

---

## Output

Single object, sorted alphabetically by key, deterministic across runs:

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

---

## End-of-run stats

Printed to stdout:

```
Scanned: 412 files
Parsed:  408
Skipped: 4 (too large; rerun with --debug to include)
Keys:    187  (static: 162, dynamic: 22, missing: 3)
Conflicts: 0
Output:  ./translations.generated.json
```

---

## Internal helpers

- `getStaticString(node): string | null` — returns the value of `StringLiteral`, or static-only `TemplateLiteral` (no expressions); otherwise `null`.
- `getTemplateKey(node): { key: string; isDynamic: boolean } | null` — reconstructs a template literal into the key form described above.
- `getObjectPropertyStringValue(objectExpression, propertyName)` — pulls a static string property value, or returns a sentinel for "present but non-static".
- `getJSXAttributeValue(openingElement, attributeName)` — returns `{ kind: "static" | "template" | "dynamic" | "missing", value? }`.
- `getJSXChildrenText(children): { value: string; isDynamic: boolean; isEmpty: boolean }` — applies the JSX-children rules above.
- `normalizeWhitespace(text)` — collapses runs of whitespace, trims, decodes entities.
- `serializeJSXElement(element)` — recursive HTML-like serializer for nested JSX defaults.
- `addTranslation(key, value, { file, line })` — the central de-dupe + conflict-detection sink.

---

## Out of scope

- No `params={{...}}` extraction (we only care about keys + defaults).
- No i18next ICU plural/select parsing.
- No `--strict` mode (`useTranslation`-import-aware) — explicitly chose heuristic matching.
- No build step, no tsup/esbuild, no dist/, no README in a sub-package.
- No watch mode. Single-shot only.

---

## Acceptance examples

### Example A — mixed shapes

Input:
```tsx
<MutationHandler
  successMessage={t("screens.question.submissionSuccessful", {
    __default__: "Questionnaire/Submission Successful!",
  })}
  errorMessage={t("screens.question.submissionFailed") || "Questionnaire/Submission Failed!"}
>
  <BackButton
    buttonTitle={<Trans localKey="common.back">Back</Trans>}
    title={<Trans localKey="screens.question.title">Questionnaire</Trans>}
  />
</MutationHandler>
```

Output:
```json
{
  "en": {
    "common.back": "Back",
    "screens.question.submissionFailed": "Questionnaire/Submission Failed!",
    "screens.question.submissionSuccessful": "Questionnaire/Submission Successful!",
    "screens.question.title": "Questionnaire"
  }
}
```

### Example B — dynamic key + dynamic child

Input:
```tsx
<Trans localKey={`answer.${slug}.name`}>{name}</Trans>
```

Output:
```json
{
  "en": {
    "answer.${slug}.name": "__dynamic__"
  }
}
```

### Example C — nested JSX default

Input:
```tsx
<Trans localKey="welcome.line">Hello <strong>world</strong></Trans>
```

Output:
```json
{
  "en": {
    "welcome.line": "Hello <strong>world</strong>"
  }
}
```
