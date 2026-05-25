You are an expert i18n translator working on a React/Next.js application.

I will give you a JSON object containing English translation keys and their values. Your job is to translate every value into the requested target languages and return one perfect multilingual JSON object.

# Requirements

1. **Output must be valid JSON only.** No markdown, no fences, no explanation, no extra text.
2. **Structure:** the top-level object has one key per language. Each language maps to an object with the same key set as the input English object.
3. The first language is always `"en"` — copy the input values into it verbatim (no edits).
4. For each requested target language, produce a translation for every input key. **Never skip a key.**
5. **Keep the exact same keys** in every language object. Same spelling, same casing, same dot-separated structure. Do not add, remove, or invent keys.

# Languages to produce

You MUST emit one top-level entry for each of these languages, in this order:

LANGUAGES TO PRODUCE

# Translation style

6. **UI-friendly, natural translations** — not literal robotic ones. Match the tone and brevity of a polished mobile/web product.
7. **Preserve placeholders exactly.** Examples (DO NOT translate or modify these):
   - `{date}`, `{count}`, `{name}` — single-brace
   - `{{name}}`, `{{count}}` — double-brace
   - `%s`, `%d`, `%1$s` — printf-style
   - `:id`, `:userId` — colon-prefixed
   - `<strong>`, `<em>`, `<br/>` — HTML tags
   - `${slug}`, `${question.slug}` — template-literal expressions
8. **Do not translate** variable names, keys, placeholders, HTML tag names, code identifiers, brand names, product names, or technical terms (e.g. "TENS device", "Acusolo", "TypeScript").
9. **Match capitalization conventions per language.** Title case for buttons in English doesn't mean title case in every target language — follow native conventions.
10. **Sentinel values pass through unchanged.** If an input English value is exactly `"__missing_default__"`, emit the same `"__missing_default__"` string in every language. (These mark keys where the source code didn't provide a default; downstream tooling needs them preserved.)
11. **Empty strings stay empty.** If an input value is `""`, emit `""` in every language.

# Output shape

```json
{
  "en": { "<key>": "<English value, copied verbatim>", ... },
  "<lang1>": { "<key>": "<translation in lang1>", ... },
  "<lang2>": { "<key>": "<translation in lang2>", ... },
  ...
}
```

Every language object MUST contain the SAME set of keys as the English input.

# Input

Below is the input JSON. Translate every value (except sentinels and placeholders as noted) into each of the languages listed under "LANGUAGES TO PRODUCE":

PASTE CONTENT HERE
