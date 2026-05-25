# Translation Quality Detection & Streaming Abort — Plan

Add quality checks to `yarn translate` so model hallucinations (mode collapse, repetition loops, mass-passthrough) are detected and reported instead of silently corrupting the output. Plus a streaming-time abort so loop generations don't waste 10+ minutes before we notice.

> **Status:** planned. No code yet. Not yet referenced from `docs/plans/README.md` — will be added once implementation lands.

---

## Background — observed failure

A 10-minute `yarn translate` run produced this for Maori (`mi`):

```jsonc
"screens.categories.namePlaceholder":        "Whakarāpopotanga o te Whakaritenga",
"screens.categories.parentCategoryPlaceholder": "Whakarāpopotanga o te Whakaritenga",
"screens.categories.serialPlaceholder":      "Whakarāpopotanga o te Whakaritenga",
"screens.dashboard.cards.activeSubs":        "Ngā Whakarāpopotanga o te Whakaritenga",
"screens.dashboard.cards.openRefunds":       "Ngā Whakarāpopotanga o te Whakaritenga",
... (30+ distinct keys all collapsing to the same value)
...
"screens.dashboard.sections.aiConversations": "Whakaaro",
"screens.dashboard.sections.aiConversations": "Whakaaro",
"screens.dashboard.sections.aiConversations": "Whakaaro",   // ×24 in the raw stream
"screens.dashboard.sections.aiConversations": "Whakaaro",
...
```

Three failure modes in one run:

| # | Failure | Symptom |
|---|---|---|
| 1 | **Mode collapse** | 30+ distinct English keys all collapse to the same Maori string |
| 2 | **Repetition loop** | `aiConversations` key emitted 24+ times consecutively in the stream |
| 3 | **Single-token collapse** | Unrelated concepts (`csvButton`, `refresh`, `retry`) all map to `"Whakarāpopotanga"` |

`JSON.parse` silently merges duplicate keys, so the final file *parses fine* — and the 24 wasted seconds in the loop are invisible after the fact unless you read the raw stream. The user has no signal that the output is bad.

### Root causes (reference, not in scope for this plan)

- Low-resource target language (Maori) — sparse training coverage in `gemma4`
- Too many languages × keys in one call (long generation amplifies drift)
- No streaming abort — 30-min timeout swallows obvious loops
- No post-hoc quality check

This plan addresses **detection** (B) and **abort** (A). Per-language batching (C) is a separate plan if needed.

---

## Goals

1. **Detect** mode collapse, repetition loops, and mass-passthrough in completed runs — surface in console + log.
2. **Abort** streaming early when a repetition loop is detected (cut 10-min hangs to ~30s).
3. **Preserve forensic artifacts** (raw stream + warning summary) when quality issues fire.
4. **Zero false positives on healthy runs** — defaults tuned so a normal `en→fr` translation produces no warnings.
5. **Non-breaking** — current `yarn translate` UX unchanged for healthy runs; warnings are additive.

---

## Approach

Two coordinated layers:

### Layer A — Post-parse quality validation

After the streaming call completes and JSON parses, run a `QualityReport` pass over the result. Emits zero or more warnings per language. Existing `validateTranslation()` stays (it checks structural completeness); the new pass adds **semantic** checks.

### Layer B — Streaming-time loop abort

Inside the existing streaming loop, keep a rolling count of `"key":` occurrences in the raw response buffer. If any single key's count exceeds a threshold mid-stream, abort the fetch via the existing `AbortController` and save partial output + a clear loop-detected error.

These layers compose: the abort triggers Layer A on whatever was generated before the loop, so the user still gets a partial usable file + a forensic summary.

---

## Detection rules (Layer A)

Six checks per non-source language. Each can fire independently and reports specific keys.

### 1. Duplicate-key-in-stream

**What it catches:** Layer B's main trigger, but also milder cases where a key was emitted 3-4 times (under the abort threshold but still suspect).

**How:** Regex-scan the raw streamed `response` text for `"<key>"\s*:\s*"` patterns. For each key, count occurrences. Subtract `expectedLangs.length` (each key should appear once per language). Anything > 0 = duplicates in stream.

```ts
const keyRe = /"([\w.${}]+)"\s*:\s*"/g;
const streamCounts = new Map<string, number>();
let m: RegExpExecArray | null;
while ((m = keyRe.exec(rawResponse)) !== null) {
    streamCounts.set(m[1], (streamCounts.get(m[1]) ?? 0) + 1);
}
const expectedPerKey = expectedLangs.length;
const duplicates = [...streamCounts]
    .filter(([, n]) => n > expectedPerKey)
    .map(([k, n]) => ({ key: k, count: n, extras: n - expectedPerKey }));
```

**Threshold:** `extras >= 2` triggers a warning (extras=1 might be a legit retry).

### 2. Mode collapse — most-common-value frequency

**What it catches:** the Maori example above. Same value pasted onto many distinct keys.

**How:** Per language, group keys by their translated value. Find the largest group.

**Threshold:** any value used in `>= max(5, 10% of keys)` keys triggers a warning, with the top 3 values listed.

```ts
function modeCollapse(langObj: Record<string, string>, totalKeys: number) {
    const valueCounts = new Map<string, string[]>();
    for (const [k, v] of Object.entries(langObj)) {
        if (!v) continue;
        const list = valueCounts.get(v) ?? [];
        list.push(k);
        valueCounts.set(v, list);
    }
    const sorted = [...valueCounts.entries()].sort((a, b) => b[1].length - a[1].length);
    const threshold = Math.max(5, Math.floor(totalKeys * 0.10));
    return sorted.filter(([, keys]) => keys.length >= threshold);
}
```

Output:
```
⚠ mi: 32 keys share value "Whakarāpopotanga o te Whakaritenga" (17% of 186) — suspected mode collapse
  example keys: screens.categories.namePlaceholder, screens.dashboard.cards.activeSubs, screens.dashboard.cards.openRefunds, … (+29)
```

### 3. Identical-to-source — passthrough ratio

**What it catches:** untranslated values (model giving up and just copying English).

**How:** Per non-source language, count keys where the translated value equals the source `en` value (case-sensitive).

**Threshold:** `>= 20%` triggers a warning. Small overlap is expected (proper nouns, brand names, technical terms like "MRR" / "CSV" / "VIP") so the threshold has headroom.

Special handling: an *exact match list* of always-allowed passthrough patterns (`/^[A-Z0-9]{2,5}$/`, single tokens that are clearly identifiers) is excluded from the count to keep the threshold meaningful.

### 4. Unique-value ratio

**What it catches:** mode collapse from a different angle — when the most-common-value check misses because the collapse is spread across 4-5 values instead of 1.

**How:** Per language, compute `uniqueValues / totalKeys`. Compare to the English ratio (which is the baseline because the user wrote those values).

**Threshold:** if `targetRatio < 0.5 * englishRatio`, warning. Means the target has half the lexical diversity of the source — strong sign of degenerate output.

### 5. Internal n-gram loop in a single value

**What it catches:** within a single translated string, the model loops e.g. `"Loading... Loading... Loading..."` or `"Le panier le panier le panier"`.

**How:** For each value with `length > 40`, slide a small window (3-word n-grams) and count repeats.

**Threshold:** same 3-word phrase appearing `>= 3` times in one value = warning.

### 6. Empty / whitespace-only values

**What it catches:** model output where the language object has all the keys but the values are empty strings or whitespace.

**How:** Per language, count keys where value is `""` or whitespace-only.

**Threshold:** `>= 10%` empty values triggers a warning.

(Note: our defensive `sortedLangBundle()` already fills missing keys with `""`, so this check distinguishes "model emitted nothing for this key" from "model never emitted this key at all".)

---

## Streaming abort logic (Layer B)

Wraps the existing `for await (chunk)` loop in `callOllama`.

### State

```ts
const streamKeyCounter = new Map<string, number>();
const ABORT_AFTER = expectedLangs.length + 3;   // e.g. 4 langs → abort if key seen 7×
let lastFlushAt = 0;
```

### On each new `chunk` of response text

1. Append chunk to a local `tail` buffer (cap at 4096 chars to bound cost).
2. Scan **only the new portion** for `"<key>"\s*:\s*"` patterns using the same regex as Layer A.
3. For each key matched, increment `streamKeyCounter`. If any count `>= ABORT_AFTER`:
    - Call `controller.abort()` on the existing AbortController.
    - Save the raw response so far to `translate-output/{timestamp}/raw_response.txt`.
    - Throw `LoopDetectedError` with the offending key + count.

### Why this doesn't false-positive

A healthy response emits each key exactly once per language. For 4 target languages + `en`, that's 5 occurrences. `ABORT_AFTER = 5 + 3 = 8` gives generous slack for the model to retry once or twice. The aiConversations example hit 24 — well past threshold within a couple of seconds of looping.

### Abort cleanup

Wrap the existing fetch in a try/catch — on `LoopDetectedError`:
1. Stop the spinner with a red `✗ Repetition loop detected after Nth occurrence of "<key>"`.
2. Save raw response (already done in the abort path).
3. **Attempt to parse partial JSON** anyway — if the stream produced valid prefix JSON (e.g. completed `en` and `fr` before looping on `mi`), recover those. Otherwise emit an empty translation.json with a header comment.
4. Run Layer A on whatever was recovered.
5. Exit code 2 (distinct from validation-warning exit, so CI can route).

---

## Output format

### Console (TTY)

Existing summary block stays. After it, a new yellow `⚠ Quality warnings:` block:

```
⚠ Quality warnings:
  mi: mode collapse — 32 keys share "Whakarāpopotanga o te Whakaritenga" (17%)
       example keys: screens.categories.namePlaceholder, screens.dashboard.cards.activeSubs, … (+30)
  mi: stream duplicates — "screens.dashboard.sections.aiConversations" appeared 24× (expected 4×)
  mi: passthrough ratio — 8% of values identical to English (4 keys, within tolerance)
  mi: empty values — 0% (clean)

  Raw response saved: translate-output/25_may_…/raw_response.txt
```

If no warnings fire, the summary block ends with the existing `✓ Validation passed` line.

### Log file

Same content as console (already mirrored via `setupLogTee`). Plus a structured `quality_report.json` written alongside the main output:

```jsonc
{
  "langs": {
    "fr": { "warnings": [], "stats": { "totalKeys": 186, "uniqueValues": 184, "modeFreq": 2, "passthroughRatio": 0.05, "emptyRatio": 0 } },
    "mi": {
      "warnings": [
        { "kind": "mode-collapse", "value": "Whakarāpopotanga o te Whakaritenga", "keys": ["…", "…"], "ratio": 0.17 },
        { "kind": "stream-duplicates", "key": "screens.dashboard.sections.aiConversations", "count": 24, "expected": 4 }
      ],
      "stats": { "totalKeys": 186, "uniqueValues": 47, "modeFreq": 32, "passthroughRatio": 0.08, "emptyRatio": 0 }
    }
  },
  "loopAbort": null,
  "rawResponsePath": null
}
```

### Forensic artifacts

When ANY warning fires:

```
translate-output/{timestamp}/
  ├── translation.json
  ├── translation.quality.json     ← structured report (always present)
  ├── raw_response.txt              ← raw streamed JSON (only if any warning fires)
  └── {timestamp}_translate.log
```

`raw_response.txt` is what `JSON.parse` saw before parsing — including the 24 duplicate-key lines for the aiConversations loop. This is the artifact the user needs when reporting model bugs upstream.

---

## Configuration

All thresholds are tunable via env vars (matching the existing `OLLAMA_*` convention) for ease of CI integration. Defaults documented below.

| Env var | Default | Effect |
|---|---|---|
| `TRANSLATE_QUALITY_LOOP_ABORT_EXTRA` | `3` | Stream-abort threshold = `expectedLangs.length + this` |
| `TRANSLATE_QUALITY_MODE_COLLAPSE_PCT` | `0.10` | Mode-collapse trigger ratio |
| `TRANSLATE_QUALITY_MODE_COLLAPSE_MIN` | `5` | Mode-collapse minimum absolute count |
| `TRANSLATE_QUALITY_PASSTHROUGH_PCT` | `0.20` | Identical-to-source warning threshold |
| `TRANSLATE_QUALITY_UNIQUE_RATIO_PCT` | `0.50` | Target unique-ratio must be ≥ this × English ratio |
| `TRANSLATE_QUALITY_NGRAM_REPEATS` | `3` | n-gram repeat count inside a single value |
| `TRANSLATE_QUALITY_EMPTY_PCT` | `0.10` | Empty-value ratio warning threshold |
| `TRANSLATE_QUALITY_DISABLE` | _unset_ | Set to `1` to skip Layer A entirely |
| `TRANSLATE_QUALITY_FAIL` | _unset_ | Set to `1` to exit code 3 on any warning (CI mode) |

No CLI flags for the MVP; env vars cover all needs and keep the script's argv-free interactive flow intact.

---

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success — no quality warnings (or warnings present but `TRANSLATE_QUALITY_FAIL` unset) |
| 1 | Generic failure (existing) — network error, JSON parse error, etc. |
| 2 | Streaming loop detected and aborted — partial output written |
| 3 | Quality warnings present + `TRANSLATE_QUALITY_FAIL=1` — output is complete, just flagged |

---

## Implementation

### New file

```
src/translate-quality.ts
```

Exports:
- `runQualityChecks(translation, source, langs, options): QualityReport`
- `formatWarnings(report, opts?): string` — for console output
- `formatJsonReport(report): object` — for translation.quality.json
- Type exports: `QualityReport`, `QualityWarning`, `LangStats`

Pure functions, no I/O — `src/translate.ts` does the wiring.

### Changes to `src/translate.ts`

1. **Top of `callOllama` body:** instantiate `streamKeyCounter` and `LoopDetectedError`.
2. **Inside the `evt.response` branch:** call `checkStreamForLoop(rawResponse, ...)` after each chunk; throw `LoopDetectedError` if triggered.
3. **Around the existing `try { fetch ... }` block in `main()`:** catch `LoopDetectedError` separately from other errors — save raw response, attempt partial JSON recovery, continue to Layer A.
4. **After `validateTranslation()`:** call `runQualityChecks()` if `!process.env.TRANSLATE_QUALITY_DISABLE`.
5. **After the summary block:** print `formatWarnings(report)` if any warnings, else the existing `✓ Validation passed` stays.
6. **At end of `main()`:** write `translation.quality.json` always; write `raw_response.txt` only if warnings fired (or if loop was aborted).
7. **Exit code:** route to 2/3 as described above.

### Changes to `src/lib/ui.ts`

None. All new output styling uses the existing `C.yellow`, `C.red`, `C.dim` helpers.

### Changes to other files

- `package.json`: no new deps
- `.gitignore`: no changes (translate-output already ignored)
- `README.md`: new "Quality detection" section under `yarn translate`
- `docs/plans/README.md`: add row for plan 04 once implementation lands

---

## Implementation order

1. Build `src/translate-quality.ts` with the six checks as pure functions
2. Unit-test each check against the broken Maori output (will need a synthetic fixture saved to `test-fixtures/mi-collapse.json`)
3. Wire Layer A into `src/translate.ts` (post-parse path)
4. Wire Layer B into the streaming loop
5. Run end-to-end smoke test with intentionally bad input (small model + Maori) to verify warnings fire
6. Run end-to-end with a healthy pair (`en → fr`) to verify zero false positives
7. Update README
8. Commit

---

## Out of scope (for this plan)

- **Per-language batching** (one Ollama call per language) — separate plan if A+B prove insufficient.
- **Auto-retry on detected hallucination** — for now, the user re-runs (different model, fewer langs).
- **Streaming-time mode-collapse detection** — only stream duplicates are detected mid-stream; mode collapse requires the full response to count value frequencies.
- **Quality scoring of translations against a reference** — semantic correctness needs a separate model or human evaluation.
- **Language-specific allow-lists** of acceptable passthroughs — beyond the simple `/^[A-Z0-9]{2,5}$/` regex.
- **Streaming write to disk** of the response as it arrives — current "buffer-then-write" stays; the raw_response.txt fallback only triggers on issues.
- **Resuming from a partially-completed run** — out of scope; user re-runs.

---

## Acceptance examples

### A — healthy run, zero warnings

```bash
yarn translate
# pick: missing_in_resource.json (100 keys), targets: fr + bn, model: gemma4:latest
```

Expected: existing summary block + `✓ Validation passed` line. No `quality.json` extra content beyond stats. No `raw_response.txt`. Exit 0.

### B — Maori repro

```bash
yarn translate
# pick: missing_in_resource.json (186 keys), targets: ar + bn + fr + mi, model: gemma4:latest
```

Expected behavior:
1. Streaming starts normally for `en`, `ar`, `bn`, `fr`.
2. When the model hits the `mi` repetition loop on `aiConversations`, Layer B aborts within 1-2 seconds of the threshold (around occurrence #8).
3. Partial `translation.json` is written with whatever JSON parsed cleanly.
4. `raw_response.txt` is saved.
5. Console shows red `✗ Repetition loop detected …` + yellow warnings block listing all detected issues for `mi`.
6. Exit code 2.

### C — passthrough heavy (e.g. very short keys translated to en)

Expected: warning on passthrough-ratio for the affected language; no abort; exit 0 (or 3 with `TRANSLATE_QUALITY_FAIL=1`).
