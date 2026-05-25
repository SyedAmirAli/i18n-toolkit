/* eslint-disable @typescript-eslint/no-explicit-any */
//
// translation-translate — interactive script that takes already-extracted
// English keys and translates them into selected target languages via a
// local Ollama instance. Output is a per-run timestamped directory
// containing one multi-language JSON file plus a plain-text log.
//
//   translate-output/{timestamp}/
//     ├── translation.json
//     └── {timestamp}_translate.log
//
// Composable with `yarn extract` / `yarn diff`. The natural pipeline:
//   extract → diff → translate
//

import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkbox, select, input as inquirerInput, Separator } from "@inquirer/prompts";
import { formatTimestamp, setupLogTee, LogTee, c, ansi } from "./index.js";
import {
    Spinner,
    StatusFooter,
    JsonPretty,
    multilineInput,
    formatError,
    rule,
    fmtMs,
    C,
} from "./lib/ui.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, "..");
const PROMPT_PATH = path.resolve(PROJECT_ROOT, "prompt/translation-prompt.md");
const LANGUAGES_JSON_PATH = path.resolve(PROJECT_ROOT, "data/languages.json");
const DIFF_OUTPUT_DIR = path.resolve(PROJECT_ROOT, "diff-output");
const TRANSLATE_OUTPUT_DIR = path.resolve(PROJECT_ROOT, "translate-output");
const PLACEHOLDER_CONTENT = "PASTE CONTENT HERE";
const PLACEHOLDER_LANGS = "LANGUAGES TO PRODUCE";
const SOURCE_LANG = "en";

const OLLAMA_URL = (process.env.OLLAMA_URL ?? "http://172.25.80.1:11434").replace(/\/$/, "");
const OLLAMA_TIMEOUT_MS = Number(process.env.OLLAMA_TIMEOUT_MS ?? 30 * 60_000);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface LanguageEntry {
    id: string;
    code: string;
    name: string;
    nativeName: string;
    active: boolean;
    countryCode?: string;
}

interface FlatKeyMap {
    [key: string]: string;
}

interface RecentDiffFile {
    absPath: string;
    relPath: string;
    mtimeMs: number;
    keyCount: number;
    ageLabel: string;
}

interface OllamaTagsResponse {
    models?: Array<{ name: string; size?: number; modified_at?: string }>;
}

interface OllamaChunk {
    response?: string;
    thinking?: string;
    done?: boolean;
    error?: string;
    prompt_eval_count?: number;
    eval_count?: number;
    prompt_eval_duration?: number;
    eval_duration?: number;
    load_duration?: number;
    total_duration?: number;
}

interface OllamaMetrics {
    promptTokens?: number;
    evalTokens?: number;
    promptEvalMs?: number;
    evalMs?: number;
    loadMs?: number;
    totalMs?: number;
}

interface StreamResult {
    response: string;
    thinking: string;
    connectMs: number;
    thinkingMs: number;
    responseMs: number;
    metrics: OllamaMetrics;
    responseTokens: number;
    thinkingTokens: number;
}

// ---------------------------------------------------------------------------
// Input loading / format detection (same rules as src/diff.ts)
// ---------------------------------------------------------------------------

/**
 * Parses a JSON string and extracts the English key→value map.
 *   - { "en": { ... } } language-wrapped → returns the en slice
 *   - { "<key>": "<value>" } flat string-valued → returns as-is
 *   - anything else → throws with a clear message
 */
function parseEnglishKeyMap(text: string, sourceLabel: string): FlatKeyMap {
    let json: unknown;
    try {
        json = JSON.parse(text);
    } catch (err) {
        throw new Error(`${sourceLabel}: invalid JSON — ${(err as Error).message}`);
    }
    if (json === null || typeof json !== "object" || Array.isArray(json)) {
        throw new Error(`${sourceLabel}: expected a JSON object at the top level`);
    }
    const topKeys = Object.keys(json as Record<string, unknown>);
    const obj = json as Record<string, unknown>;
    const wrapped = topKeys.length > 0 && topKeys.every((k) => typeof obj[k] === "object" && obj[k] !== null);

    let flat: Record<string, unknown>;
    if (wrapped) {
        if (!(SOURCE_LANG in obj)) {
            throw new Error(
                `${sourceLabel}: language-wrapped JSON has no "${SOURCE_LANG}" entry (available: ${topKeys.join(", ")})`
            );
        }
        flat = obj[SOURCE_LANG] as Record<string, unknown>;
    } else {
        flat = obj;
    }

    const result: FlatKeyMap = {};
    for (const [k, v] of Object.entries(flat)) {
        if (typeof v !== "string") continue;
        result[k] = v;
    }
    if (Object.keys(result).length === 0) {
        throw new Error(`${sourceLabel}: no string-valued keys found`);
    }
    return result;
}

function cleanPath(raw: string): string {
    let s = raw.trim();
    if (
        (s.startsWith('"') && s.endsWith('"')) ||
        (s.startsWith("'") && s.endsWith("'")) ||
        (s.startsWith("`") && s.endsWith("`"))
    ) {
        s = s.slice(1, -1);
    }
    return s;
}

// ---------------------------------------------------------------------------
// Recent diff outputs — scan diff-output/*/missing_in_resource.json
// ---------------------------------------------------------------------------

async function findRecentDiffOutputs(max = 5): Promise<RecentDiffFile[]> {
    let dirEntries: string[] = [];
    try {
        dirEntries = await fs.readdir(DIFF_OUTPUT_DIR);
    } catch {
        return [];
    }

    const candidates: Array<{ abs: string; mtimeMs: number; keyCount: number }> = [];
    for (const dirName of dirEntries) {
        const filePath = path.join(DIFF_OUTPUT_DIR, dirName, "missing_in_resource.json");
        try {
            const st = await fs.stat(filePath);
            if (!st.isFile()) continue;
            const text = await fs.readFile(filePath, "utf8");
            const json = JSON.parse(text) as Record<string, unknown>;
            const enSlice = (json[SOURCE_LANG] as Record<string, unknown> | undefined) ?? json;
            const keyCount = typeof enSlice === "object" && enSlice !== null ? Object.keys(enSlice).length : 0;
            candidates.push({ abs: filePath, mtimeMs: st.mtimeMs, keyCount });
        } catch {
            // ignore unreadable / malformed files
        }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates.slice(0, max).map((it) => ({
        absPath: it.abs,
        relPath: path.relative(process.cwd(), it.abs),
        mtimeMs: it.mtimeMs,
        keyCount: it.keyCount,
        ageLabel: humanAge(Date.now() - it.mtimeMs),
    }));
}

function humanAge(ms: number): string {
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s ago`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    return `${d}d ago`;
}

// ---------------------------------------------------------------------------
// Language picker — searchable multi-select from data/languages.json
// ---------------------------------------------------------------------------

async function loadLanguages(): Promise<LanguageEntry[]> {
    const text = await fs.readFile(LANGUAGES_JSON_PATH, "utf8");
    const arr = JSON.parse(text) as LanguageEntry[];
    return arr.filter((l) => l && l.active && l.code);
}

async function promptTargetLanguages(allLangs: LanguageEntry[]): Promise<LanguageEntry[]> {
    // Pin the source language at the top (shown but disabled — it's always in
    // the output verbatim, you can't pick it as a target). Keep everything
    // else in the file's natural order. Index rows so the user can see total
    // count at a glance.
    const source = allLangs.find((l) => l.code === SOURCE_LANG);
    const targets = allLangs.filter((l) => l.code !== SOURCE_LANG);
    const ordered = source ? [source, ...targets] : targets;
    const idxWidth = String(ordered.length).length;

    const selected = await checkbox<string>({
        message: `Select target languages (${targets.length} available, ${SOURCE_LANG} is the source — space to toggle, enter to submit):`,
        pageSize: 25,
        loop: false,
        required: true,
        choices: ordered.map((l, i) => {
            const isSource = l.code === SOURCE_LANG;
            const native = l.nativeName && l.nativeName !== l.name ? `  (${l.nativeName})` : "";
            const suffix = isSource ? `  ${C.dim("← source, always in output")}` : "";
            return {
                name: `${String(i + 1).padStart(idxWidth)}.  ${l.code.padEnd(8)} ${l.name}${native}${suffix}`,
                value: l.code,
                short: l.code,
                checked: isSource,
                disabled: isSource ? "(source — always included)" : false,
            };
        }),
    });
    const codeSet = new Set(selected);
    return targets.filter((l) => codeSet.has(l.code));
}

// ---------------------------------------------------------------------------
// Model picker — fetch GET /api/tags
// ---------------------------------------------------------------------------

async function fetchModels(spinner: Spinner): Promise<string[]> {
    spinner.start(`Fetching available models from ${C.dim(OLLAMA_URL)}`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    try {
        const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: controller.signal });
        if (!res.ok) {
            spinner.fail(`Ollama returned HTTP ${res.status}`);
            throw new Error(`Ollama /api/tags HTTP ${res.status} ${res.statusText}`);
        }
        const json = (await res.json()) as OllamaTagsResponse;
        const names = (json.models ?? []).map((m) => m.name).filter(Boolean);
        if (names.length === 0) {
            spinner.fail("No models available on Ollama");
            throw new Error(`No models found at ${OLLAMA_URL}. Pull a model first (e.g. \`ollama pull llama3.2\`).`);
        }
        spinner.succeed(`Found ${C.bold(String(names.length))} model(s)`);
        return names;
    } finally {
        clearTimeout(timer);
    }
}

async function promptModel(models: string[]): Promise<string> {
    return select<string>({
        message: "Select a model:",
        pageSize: Math.min(15, models.length),
        loop: false,
        choices: models.map((name) => ({ name, value: name })),
    });
}

// ---------------------------------------------------------------------------
// Input step — three modes: recent / file path / paste inline
// ---------------------------------------------------------------------------

interface PickedInput {
    /** Where the content came from, for logging */
    sourceLabel: string;
    /** Parsed English key→value map */
    keyMap: FlatKeyMap;
}

async function promptInput(recents: RecentDiffFile[]): Promise<PickedInput> {
    type Mode = "recent" | "path" | "paste";
    interface ModeChoice {
        kind: "mode";
        value: Mode;
    }
    interface RecentChoice {
        kind: "recent";
        value: string;
        file: RecentDiffFile;
    }
    type Choice = ModeChoice | RecentChoice;

    const choices: Array<{ name: string; value: Choice; short?: string } | Separator> = [];

    if (recents.length > 0) {
        choices.push(new Separator(c.label("  Recent missing_in_resource.json files:")));
        for (const r of recents) {
            choices.push({
                name: `${r.relPath}  ${C.dim(`(${r.keyCount} keys, ${r.ageLabel})`)}`,
                value: { kind: "recent", value: r.absPath, file: r },
                short: r.relPath,
            });
        }
        choices.push(new Separator(c.label("  Other options:")));
    }
    choices.push({
        name: "Paste a JSON file path",
        value: { kind: "mode", value: "path" },
        short: "file path",
    });
    choices.push({
        name: "Paste content inline (multi-line)",
        value: { kind: "mode", value: "paste" },
        short: "inline paste",
    });

    const pick = await select<Choice>({
        message: "Input source:",
        pageSize: Math.min(20, choices.length),
        loop: false,
        choices,
    });

    if (pick.kind === "recent") {
        const text = await fs.readFile(pick.file.absPath, "utf8");
        return {
            sourceLabel: pick.file.absPath,
            keyMap: parseEnglishKeyMap(text, pick.file.absPath),
        };
    }

    if (pick.value === "path") {
        // Loop until we get a valid, parseable file
        while (true) {
            const raw = await inquirerInput({
                message: "Paste a JSON file path:",
                validate: (v) => (v.trim().length > 0 ? true : "Path required"),
            });
            const p = path.resolve(cleanPath(raw));
            try {
                const st = await fs.stat(p);
                if (!st.isFile() || !p.toLowerCase().endsWith(".json")) {
                    console.log(c.err(`  Not a .json file: ${p}\n`));
                    continue;
                }
                const text = await fs.readFile(p, "utf8");
                return { sourceLabel: p, keyMap: parseEnglishKeyMap(text, p) };
            } catch (err) {
                console.log(c.err(`  ${(err as Error).message}\n`));
            }
        }
    }

    // paste inline
    const pasted = await multilineInput({
        title: "Paste JSON content (extractor-shape or flat)",
        hints: [
            "Press Enter to submit · Shift+Enter for a new line",
            "Right-click or Ctrl+Shift+V to paste (newlines preserved)",
            "Press Ctrl+C to cancel",
        ],
    });
    return { sourceLabel: "<inline paste>", keyMap: parseEnglishKeyMap(pasted, "inline paste") };
}

// ---------------------------------------------------------------------------
// Ollama streaming call (adapted from simplelocalize/generate-translation.ts)
// ---------------------------------------------------------------------------

async function callOllama(model: string, prompt: string, spinner: Spinner): Promise<StreamResult> {
    const url = `${OLLAMA_URL}/api/generate`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OLLAMA_TIMEOUT_MS);

    spinner.start(`Connecting to Ollama ${C.dim(`(${model} @ ${OLLAMA_URL})`)}`);

    let response = "";
    let thinking = "";
    let connectMs = 0;
    let thinkingMs = 0;
    let responseMs = 0;
    let responseTokens = 0;
    let thinkingTokens = 0;
    let metrics: OllamaMetrics = {};
    const footer = new StatusFooter();
    const pretty = new JsonPretty();

    try {
        const res = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                model,
                prompt,
                stream: true,
                format: "json",
                think: true,
                options: { temperature: 0.2 },
            }),
            signal: controller.signal,
        });

        if (!res.ok) {
            spinner.fail(`Ollama returned HTTP ${res.status}`);
            throw new Error(`Ollama HTTP ${res.status} ${res.statusText}: ${await res.text()}`);
        }
        if (!res.body) throw new Error("Ollama response has no body");

        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        const state: { mode: "idle" | "thinking" | "response"; modeStartT: number; connected: boolean } = {
            mode: "idle",
            modeStartT: 0,
            connected: false,
        };

        const renderStatus = (): string => {
            const elapsed = (Date.now() - state.modeStartT) / 1000;
            const tokens = state.mode === "thinking" ? thinkingTokens : responseTokens;
            const chars = state.mode === "thinking" ? thinking.length : response.length;
            const rate = elapsed > 0 ? tokens / elapsed : 0;
            const kb = (chars / 1024).toFixed(1);
            return (
                `${C.cyan("⏱")}  ` +
                `${C.bold(elapsed.toFixed(1) + "s")}  ${C.gray("│")}  ` +
                `${C.bold(String(tokens))} tok  ${C.gray("│")}  ` +
                `${C.bold(rate.toFixed(1))} tok/s  ${C.gray("│")}  ` +
                `${C.bold(kb + "KB")}`
            );
        };

        const ensureConnected = (): void => {
            if (state.connected) return;
            connectMs = spinner.succeed("Connected");
            process.stdout.write("\n");
            state.connected = true;
        };

        const enterMode = (next: "thinking" | "response"): void => {
            if (state.mode === next) return;
            ensureConnected();
            footer.dispose();
            if (state.mode === "thinking") {
                thinkingMs = Date.now() - state.modeStartT;
                process.stdout.write(
                    C.dim(`...done thinking. (${(thinkingMs / 1000).toFixed(1)}s, ${thinkingTokens} tok)\n\n`)
                );
            }
            if (next === "thinking") {
                process.stdout.write(C.cyanBold("Thinking...\n"));
                process.stdout.write(C.bold("Thinking Process:\n\n"));
            } else {
                process.stdout.write(C.greenBold("Response:\n"));
            }
            state.mode = next;
            state.modeStartT = Date.now();
            footer.setProvider(renderStatus);
            footer.startTicker(150);
        };

        let done = false;
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            if (done) break;
            buffer += decoder.decode(chunk, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf("\n")) !== -1) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (!line) continue;
                let evt: OllamaChunk;
                try {
                    evt = JSON.parse(line) as OllamaChunk;
                } catch {
                    continue;
                }
                if (evt.error) {
                    footer.dispose();
                    spinner.stop();
                    process.stdout.write("\n");
                    throw new Error(`Ollama error: ${evt.error}`);
                }
                if (evt.thinking) {
                    enterMode("thinking");
                    thinking += evt.thinking;
                    thinkingTokens++;
                    footer.write(evt.thinking, C.dim);
                }
                if (evt.response) {
                    enterMode("response");
                    response += evt.response;
                    responseTokens++;
                    footer.write(pretty.transform(evt.response));
                }
                if (evt.done) {
                    metrics = {
                        promptTokens: evt.prompt_eval_count,
                        evalTokens: evt.eval_count,
                        promptEvalMs:
                            evt.prompt_eval_duration !== undefined
                                ? evt.prompt_eval_duration / 1_000_000
                                : undefined,
                        evalMs: evt.eval_duration !== undefined ? evt.eval_duration / 1_000_000 : undefined,
                        loadMs: evt.load_duration !== undefined ? evt.load_duration / 1_000_000 : undefined,
                        totalMs: evt.total_duration !== undefined ? evt.total_duration / 1_000_000 : undefined,
                    };
                    done = true;
                    break;
                }
            }
        }

        footer.dispose();
        spinner.stop();
        if (state.mode === "thinking") {
            thinkingMs = Date.now() - state.modeStartT;
            process.stdout.write(
                C.dim(`\n...done thinking. (${(thinkingMs / 1000).toFixed(1)}s, ${thinkingTokens} tok)\n`)
            );
        }
        if (state.mode === "response") {
            responseMs = Date.now() - state.modeStartT;
            process.stdout.write("\n");
        }

        return { response, thinking, connectMs, thinkingMs, responseMs, metrics, responseTokens, thinkingTokens };
    } finally {
        clearTimeout(timer);
        footer.dispose();
        spinner.stop();
    }
}

/** Extracts a JSON object from text — fence-aware, falls back to braces. */
function extractJSON(text: string): string {
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence && fence[1]) return fence[1].trim();
    const first = text.indexOf("{");
    const last = text.lastIndexOf("}");
    if (first !== -1 && last > first) return text.slice(first, last + 1);
    return text.trim();
}

// ---------------------------------------------------------------------------
// Prompt rendering + validation
// ---------------------------------------------------------------------------

function renderPrompt(template: string, langs: LanguageEntry[], keyMap: FlatKeyMap): string {
    if (!template.includes(PLACEHOLDER_CONTENT) || !template.includes(PLACEHOLDER_LANGS)) {
        throw new Error(
            `Prompt template at ${PROMPT_PATH} must contain both "${PLACEHOLDER_CONTENT}" and "${PLACEHOLDER_LANGS}" placeholders.`
        );
    }
    // Build the language list block
    const langList = [
        `- ${SOURCE_LANG} = English (source — copy values verbatim into the "en" object)`,
        ...langs.map((l) => {
            const native = l.nativeName && l.nativeName !== l.name ? ` (${l.nativeName})` : "";
            return `- ${l.code} = ${l.name}${native}`;
        }),
    ].join("\n");

    const sourceJson = JSON.stringify({ [SOURCE_LANG]: keyMap }, null, 2);

    return template.replace(PLACEHOLDER_LANGS, langList).replace(PLACEHOLDER_CONTENT, sourceJson);
}

interface ValidationReport {
    allLangsPresent: boolean;
    missingLangs: string[];
    perLangMissingKeys: Record<string, string[]>;
    perLangExtraKeys: Record<string, string[]>;
}

function validateTranslation(
    parsed: unknown,
    expectedLangs: string[],
    expectedKeys: string[]
): ValidationReport {
    const report: ValidationReport = {
        allLangsPresent: true,
        missingLangs: [],
        perLangMissingKeys: {},
        perLangExtraKeys: {},
    };
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ...report, allLangsPresent: false, missingLangs: expectedLangs };
    }
    const obj = parsed as Record<string, unknown>;
    const keySet = new Set(expectedKeys);

    for (const lang of expectedLangs) {
        const langObj = obj[lang];
        if (!langObj || typeof langObj !== "object" || Array.isArray(langObj)) {
            report.allLangsPresent = false;
            report.missingLangs.push(lang);
            continue;
        }
        const actualKeys = new Set(Object.keys(langObj as Record<string, unknown>));
        const missing: string[] = [];
        for (const k of expectedKeys) if (!actualKeys.has(k)) missing.push(k);
        const extra: string[] = [];
        for (const k of actualKeys) if (!keySet.has(k)) extra.push(k);
        if (missing.length) report.perLangMissingKeys[lang] = missing;
        if (extra.length) report.perLangExtraKeys[lang] = extra;
    }
    return report;
}

// ---------------------------------------------------------------------------
// Output writing — sorts each language's keys alphabetically
// ---------------------------------------------------------------------------

function sortedLangBundle(
    parsed: Record<string, Record<string, string>>,
    expectedLangs: string[],
    expectedKeys: string[]
): Record<string, Record<string, string>> {
    const sortedKeys = [...expectedKeys].sort();
    const out: Record<string, Record<string, string>> = {};
    for (const lang of expectedLangs) {
        const langObj = parsed[lang] ?? {};
        const sortedObj: Record<string, string> = {};
        for (const k of sortedKeys) {
            sortedObj[k] = typeof langObj[k] === "string" ? langObj[k] : "";
        }
        out[lang] = sortedObj;
    }
    return out;
}

// ---------------------------------------------------------------------------
// Header / summary printers
// ---------------------------------------------------------------------------

function printHeader(args: {
    model: string;
    sourceLabel: string;
    keyCount: number;
    langs: LanguageEntry[];
    outputDir: string;
}): void {
    process.stdout.write("\n");
    process.stdout.write(`  ${C.cyanBold("Translation Generator")}\n`);
    process.stdout.write(`  ${rule()}\n`);
    process.stdout.write(`  ${C.dim("Model    :")} ${args.model} ${C.dim("@")} ${OLLAMA_URL}\n`);
    process.stdout.write(`  ${C.dim("Input    :")} ${args.sourceLabel}\n`);
    process.stdout.write(`  ${C.dim("Keys     :")} ${args.keyCount}\n`);
    const langCodes = [SOURCE_LANG, ...args.langs.map((l) => l.code)].join(", ");
    process.stdout.write(
        `  ${C.dim("Languages:")} ${args.langs.length + 1} ${C.dim(`(${langCodes})`)}\n`
    );
    process.stdout.write(`  ${C.dim("Output   :")} ${args.outputDir}\n`);
    process.stdout.write(`  ${rule()}\n\n`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
    const startedAt = new Date();
    const timestamp = formatTimestamp(startedAt);
    const runDir = path.join(TRANSLATE_OUTPUT_DIR, timestamp);
    await fs.mkdir(runDir, { recursive: true });
    const outputPath = path.join(runDir, "translation.json");
    const logAbs = path.join(runDir, `${timestamp}_translate.log`);
    const stream = createWriteStream(logAbs, { flags: "a" });
    const logTee: LogTee = setupLogTee(stream);

    const tag = c.head("[translation-translate]");
    console.log(`${tag} run started ${c.label(startedAt.toISOString())}`);
    console.log(`${tag} output ${c.path(runDir)}`);
    console.log("");

    // -- Step 1/3: input --------------------------------------------------
    console.log(c.head("[Step 1/3] Input"));
    const recents = await findRecentDiffOutputs(5);
    const picked = await promptInput(recents);
    console.log(
        `  ${c.label("loaded")} ${c.value(Object.keys(picked.keyMap).length)} ${c.label("english keys from")} ${c.path(picked.sourceLabel)}`
    );
    console.log("");

    // -- Step 2/3: target languages --------------------------------------
    console.log(c.head("[Step 2/3] Target languages"));
    const allLangs = await loadLanguages();
    const selectedLangs = await promptTargetLanguages(allLangs);
    console.log(
        `  ${c.label("targets:")} ${selectedLangs.map((l) => c.value(l.code)).join(c.label(", "))} ${c.label(`(${selectedLangs.length} languages)`)}`
    );
    console.log("");

    // -- Step 3/3: model --------------------------------------------------
    console.log(c.head("[Step 3/3] Model"));
    const modelSpinner = new Spinner();
    const models = await fetchModels(modelSpinner);
    const model = await promptModel(models);
    console.log(`  ${c.label("model:")} ${c.value(model)}`);
    console.log("");

    // -- Render + run -----------------------------------------------------
    printHeader({
        model,
        sourceLabel: picked.sourceLabel,
        keyCount: Object.keys(picked.keyMap).length,
        langs: selectedLangs,
        outputDir: path.relative(process.cwd(), runDir),
    });

    const promptTemplate = await fs.readFile(PROMPT_PATH, "utf8");
    const prompt = renderPrompt(promptTemplate, selectedLangs, picked.keyMap);

    const t0 = Date.now();
    const spinner = new Spinner();
    const { response, thinking, connectMs, thinkingMs, responseMs, metrics, responseTokens, thinkingTokens } =
        await callOllama(model, prompt, spinner);
    const totalMs = Date.now() - t0;

    // -- Parse + validate -------------------------------------------------
    const jsonText = extractJSON(response);
    let parsed: unknown;
    try {
        parsed = JSON.parse(jsonText);
    } catch (e) {
        const debugPath = `${outputPath}.raw.txt`;
        await fs.writeFile(debugPath, response, "utf8");
        throw new Error(
            `Failed to parse JSON from model output. Raw response saved to ${debugPath}.\n${(e as Error).message}`
        );
    }

    const expectedLangs = [SOURCE_LANG, ...selectedLangs.map((l) => l.code)];
    const expectedKeys = Object.keys(picked.keyMap);
    const report = validateTranslation(parsed, expectedLangs, expectedKeys);

    // -- Write sorted output ---------------------------------------------
    const sorted = sortedLangBundle(parsed as Record<string, Record<string, string>>, expectedLangs, expectedKeys);
    await fs.writeFile(outputPath, JSON.stringify(sorted, null, 2) + "\n", "utf8");

    // -- Summary ----------------------------------------------------------
    const responseRate =
        metrics.evalTokens && metrics.evalMs ? ((metrics.evalTokens / metrics.evalMs) * 1000).toFixed(1) : "—";

    process.stdout.write(`\n  ${rule()}\n`);
    process.stdout.write(`  ${C.greenBold("✓ Done")} ${C.dim(`in ${(totalMs / 1000).toFixed(1)}s total`)}\n`);
    process.stdout.write(`  ${rule()}\n`);
    process.stdout.write(`  ${C.bold("Timings")}\n`);
    process.stdout.write(
        `  ${C.dim("   connect  :")} ${fmtMs(connectMs)}   ${C.dim("load:")} ${fmtMs(metrics.loadMs)}\n`
    );
    process.stdout.write(
        `  ${C.dim("   thinking :")} ${fmtMs(thinkingMs)} ${C.dim(`(${thinkingTokens} tok streamed)`)}\n`
    );
    process.stdout.write(
        `  ${C.dim("   response :")} ${fmtMs(responseMs)} ${C.dim(`(${responseTokens} tok streamed)`)}\n`
    );
    process.stdout.write(`  ${C.bold("Tokens")} ${C.dim("(from Ollama)")}\n`);
    process.stdout.write(
        `  ${C.dim("   prompt   :")} ${fmtTokOrDash(metrics.promptTokens)} tok   ${C.dim("eval:")} ${fmtMs(metrics.promptEvalMs)}\n`
    );
    process.stdout.write(
        `  ${C.dim("   output   :")} ${fmtTokOrDash(metrics.evalTokens)} tok   ${C.dim("eval:")} ${fmtMs(metrics.evalMs)}   ${C.dim("rate:")} ${responseRate} tok/s\n`
    );
    process.stdout.write(`  ${C.bold("Output")}\n`);
    process.stdout.write(
        `  ${C.dim("   json     :")} ${response.length} chars, ${expectedLangs.length} langs ${C.dim(`(${expectedLangs.join(", ")})`)}\n`
    );
    process.stdout.write(`  ${C.dim("   thinking :")} ${thinking.length} chars\n`);
    process.stdout.write(`  ${C.dim("   wrote    :")} ${outputPath}\n`);
    process.stdout.write(`  ${C.dim("   log      :")} ${logAbs}\n`);

    if (report.missingLangs.length > 0 || Object.keys(report.perLangMissingKeys).length > 0) {
        process.stdout.write(`\n  ${C.yellowBold("⚠ Validation warnings:")}\n`);
        if (report.missingLangs.length > 0) {
            process.stdout.write(
                `  ${C.dim("   missing langs:")} ${report.missingLangs.join(", ")}\n`
            );
        }
        for (const [lang, keys] of Object.entries(report.perLangMissingKeys)) {
            const preview = keys.slice(0, 5).join(", ") + (keys.length > 5 ? `, … (+${keys.length - 5})` : "");
            process.stdout.write(`  ${C.dim(`   ${lang} missing ${keys.length} key(s):`)} ${preview}\n`);
        }
        for (const [lang, keys] of Object.entries(report.perLangExtraKeys)) {
            const preview = keys.slice(0, 5).join(", ") + (keys.length > 5 ? `, … (+${keys.length - 5})` : "");
            process.stdout.write(`  ${C.dim(`   ${lang} extra ${keys.length} key(s):`)} ${preview}\n`);
        }
    } else {
        process.stdout.write(`\n  ${C.green("✓ Validation passed")} ${C.dim("(all languages have all keys)")}\n`);
    }
    process.stdout.write(`  ${rule()}\n\n`);

    await logTee.teardown();
}

function fmtTokOrDash(n: number | undefined): string {
    return n === undefined ? C.dim("—") : String(n);
}

main().catch((err) => {
    process.stdout.write("\n");
    console.error(formatError(err));
    process.stdout.write(`\n${ansi.red}${ansi.bold}[fatal]${ansi.reset} translation failed\n`);
    process.exit(1);
});
