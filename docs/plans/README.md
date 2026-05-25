# Design plans

This folder holds the design documents that guided each CLI in this project. Each plan was written **before** the corresponding feature was built, then refined as decisions were made during implementation. They're kept here so contributors can understand the **why** behind specific choices — not just what the code does.

## Index

| Plan | Feature | What it covers |
|---|---|---|
| [`01-translation-extractor.plan.md`](./01-translation-extractor.plan.md) | `yarn extract` | The AST-based key extractor: patterns matched, options, output format, conflict handling, traversal architecture, JSX serialization rules. |
| [`02-translation-diff.plan.md`](./02-translation-diff.plan.md) | `yarn diff` | The diff tool: prompt design, CLI flags, source-kind autodetection (directory vs JSON file), language slice picking, diff rules, and per-run output layout. |
| [`03-translate.plan.md`](./03-translate.plan.md) | `yarn translate` | The Ollama-backed translator: interactive 3-step flow (input / target languages / model), recent-file suggestions, prompt template, validation, output shape, and the ported UI primitives in `src/lib/ui.ts`. |

## How to read these

- Each plan opens with the **approach** and **scope decisions** that shaped it.
- Sections are roughly: usage → options → rules → output → architecture → out-of-scope.
- Tables describe behavior in terms of input → output, not implementation specifics.
- "Out of scope" sections are deliberate non-goals, not future work. Future work lives in [`../../README.md#roadmap`](../../README.md#roadmap).

## Writing a new plan

When adding a new command or major feature:

1. Create `docs/plans/{NN}-{feature-name}.plan.md` (NN = next sequence number).
2. Add a row to the index table above.
3. Open a PR for the plan first if the change is non-trivial — easier to discuss the design before code review.
4. Follow the structure of the existing plans (approach → run modes → rules → output → implementation details → out of scope → acceptance examples).
