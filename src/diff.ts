/* eslint-disable @typescript-eslint/no-explicit-any */
//
// translation-diff — interactive script that compares the keys produced by
// the extractor (run live against a source directory, or loaded from a
// pre-extracted JSON file) against a translation resource file, and emits
// two JSON files plus a log:
//
//   diff-output/{timestamp}/
//     missing_in_resource.json     — keys in extractor, not in resource
//     missing_in_extractor.json    — keys in resource, not in extractor
//     {timestamp}_translation_diff.log
//
// Rules:
//   - extractor values of "__dynamic__" are skipped from comparison
//   - extractor values of "__missing_default__" still count as present
//     (they appear in missing_in_resource.json with that sentinel value)
//   - empty-string ("") values in resource are treated as missing
//   - resource files may be flat ({ key: value }) or language-wrapped
//     ({ en: { key: value }, fr: {...} }) — autodetected; "en" picked
//

import { createInterface } from "node:readline/promises";
import fs from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { stdin as input, stdout as output } from "node:process";

import { runExtraction, formatTimestamp, setupLogTee, LogTee, c, ansi, DYNAMIC } from "./index.js";

const TARGET_LANG = "en";
const DIFF_OUTPUT_DIR = "./diff-output";

// ---------------------------------------------------------------------------
// CLI flags (optional — bypass prompts when provided)
// ---------------------------------------------------------------------------

interface DiffCliOptions {
    src: string | null;
    resource: string | null;
}

function parseDiffArgs(argv: string[]): DiffCliOptions {
    const opts: DiffCliOptions = { src: null, resource: null };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (!arg.startsWith("--")) continue;
        const [flagRaw, eqVal] = arg.includes("=") ? arg.split(/=(.+)/) : [arg, undefined];
        const flag = flagRaw.slice(2);
        const consumeStr = () => (eqVal !== undefined ? eqVal : argv[++i]);
        switch (flag) {
            case "src":
                opts.src = consumeStr();
                break;
            case "resource":
                opts.resource = consumeStr();
                break;
            default:
                console.warn(`${ansi.yellow}[warn]${ansi.reset} unknown flag: --${flag}`);
        }
    }
    return opts;
}

// ---------------------------------------------------------------------------
// User prompts
// ---------------------------------------------------------------------------

/** Strips surrounding whitespace and a single layer of matching quotes. */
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

interface SourceInput {
    kind: "directory" | "json";
    absPath: string;
}

/**
 * Resolves a path string into a SourceInput (directory or JSON file).
 * Returns an error message on failure, instead of throwing, so prompt loops
 * can re-prompt cleanly.
 */
async function resolveSourcePath(p: string): Promise<SourceInput | { error: string }> {
    if (!p) return { error: "Empty input." };
    const abs = path.resolve(p);
    try {
        const st = await fs.stat(abs);
        if (st.isDirectory()) return { kind: "directory", absPath: abs };
        if (st.isFile()) {
            if (!abs.toLowerCase().endsWith(".json")) return { error: `Not a .json file: ${abs}` };
            return { kind: "json", absPath: abs };
        }
        return { error: `Not a file or directory: ${abs}` };
    } catch (err) {
        return { error: `Path not accessible: ${abs} — ${(err as Error).message}` };
    }
}

async function resolveResourcePath(p: string): Promise<{ absPath: string } | { error: string }> {
    if (!p) return { error: "Empty input." };
    const abs = path.resolve(p);
    try {
        const st = await fs.stat(abs);
        if (!st.isFile()) return { error: `Not a file: ${abs}` };
        if (!abs.toLowerCase().endsWith(".json")) return { error: `Not a .json file: ${abs}` };
        return { absPath: abs };
    } catch (err) {
        return { error: `Path not accessible: ${abs} — ${(err as Error).message}` };
    }
}

async function promptForSource(rl: ReturnType<typeof createInterface>): Promise<SourceInput> {
    while (true) {
        console.log(c.head("[1/2] Webapp source"));
        console.log(c.label("  Paste a path. Accepts either:"));
        console.log(c.label("    - a directory  (will run the extractor live)"));
        console.log(c.label("    - a JSON file  (will use directly, must be extractor-shaped)"));
        const raw = await rl.question(`  ${c.value(">")} `);
        const resolved = await resolveSourcePath(cleanPath(raw));
        if ("error" in resolved) {
            console.log(c.err(`  ${resolved.error}\n`));
            continue;
        }
        return resolved;
    }
}

async function promptForResource(rl: ReturnType<typeof createInterface>): Promise<string> {
    while (true) {
        console.log("");
        console.log(c.head("[2/2] Resource file"));
        console.log(c.label("  Paste a JSON file path (flat or language-wrapped):"));
        const raw = await rl.question(`  ${c.value(">")} `);
        const resolved = await resolveResourcePath(cleanPath(raw));
        if ("error" in resolved) {
            console.log(c.err(`  ${resolved.error}\n`));
            continue;
        }
        return resolved.absPath;
    }
}

// ---------------------------------------------------------------------------
// JSON loading + lang-slice extraction
// ---------------------------------------------------------------------------

interface FlatKeyMap {
    [key: string]: string;
}

interface LoadedKeySet {
    /** All keys regardless of value (the raw "what was found in the file"). */
    raw: FlatKeyMap;
    /** Keys whose value is "" in the source — treated as missing later. */
    emptyValueKeys: string[];
    /** When the source was lang-wrapped, the language code that was picked. */
    pickedLang: string | null;
    /** Was the source detected as language-wrapped? */
    wasLangWrapped: boolean;
    /** Available languages when the source was lang-wrapped. */
    availableLangs: string[];
}

/**
 * Loads a JSON file and returns its key→value map. If the top-level values
 * are objects (i.e. the file is language-wrapped, like { en: { ... }, fr: { ... } }),
 * picks the "en" slice. Empty-string values are recorded separately.
 */
async function loadKeyMap(filePath: string, sourceLabel: string): Promise<LoadedKeySet> {
    const text = await fs.readFile(filePath, "utf8");
    const json = JSON.parse(text);
    if (json === null || typeof json !== "object" || Array.isArray(json)) {
        throw new Error(`${sourceLabel}: expected a JSON object at the top level`);
    }

    const topKeys = Object.keys(json);
    const wasLangWrapped = topKeys.length > 0 && topKeys.every((k) => typeof json[k] === "object" && json[k] !== null);

    let flat: Record<string, unknown>;
    let pickedLang: string | null = null;
    if (wasLangWrapped) {
        if (!(TARGET_LANG in json)) {
            throw new Error(
                `${sourceLabel}: language-wrapped JSON has no "${TARGET_LANG}" entry (available: ${topKeys.join(", ")})`
            );
        }
        flat = json[TARGET_LANG] as Record<string, unknown>;
        pickedLang = TARGET_LANG;
    } else {
        flat = json as Record<string, unknown>;
    }

    const raw: FlatKeyMap = {};
    const emptyValueKeys: string[] = [];
    for (const [k, v] of Object.entries(flat)) {
        if (typeof v !== "string") continue; // ignore unexpected nested objects/arrays
        if (v === "") emptyValueKeys.push(k);
        raw[k] = v;
    }

    return {
        raw,
        emptyValueKeys,
        pickedLang,
        wasLangWrapped,
        availableLangs: wasLangWrapped ? topKeys : [],
    };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
    const startedAt = new Date();
    const timestamp = formatTimestamp(startedAt);
    const runDir = path.resolve(DIFF_OUTPUT_DIR, timestamp);
    await fs.mkdir(runDir, { recursive: true });
    const logAbs = path.join(runDir, `${timestamp}_translation_diff.log`);
    const missingInResourcePath = path.join(runDir, "missing_in_resource.json");
    const missingInExtractorPath = path.join(runDir, "missing_in_extractor.json");

    const stream = createWriteStream(logAbs, { flags: "a" });
    const logTee: LogTee = setupLogTee(stream);

    const tag = c.head("[translation-diff]");
    console.log(`${tag} run started ${c.label(startedAt.toISOString())}`);
    console.log(`${tag} output ${c.path(runDir)}`);
    console.log("");

    // ---------------------------------------------------------------------
    // Inputs — CLI flags win; otherwise prompt interactively.
    // ---------------------------------------------------------------------
    const cli = parseDiffArgs(process.argv.slice(2));
    let source: SourceInput;
    let resourcePath: string;

    if (cli.src && cli.resource) {
        // Both provided via flags — no prompts at all.
        const srcResolved = await resolveSourcePath(cleanPath(cli.src));
        if ("error" in srcResolved) throw new Error(`--src: ${srcResolved.error}`);
        source = srcResolved;

        const resResolved = await resolveResourcePath(cleanPath(cli.resource));
        if ("error" in resResolved) throw new Error(`--resource: ${resResolved.error}`);
        resourcePath = resResolved.absPath;
    } else {
        // At least one missing — open readline and prompt for what's missing.
        const rl = createInterface({ input, output });
        try {
            if (cli.src) {
                const srcResolved = await resolveSourcePath(cleanPath(cli.src));
                if ("error" in srcResolved) throw new Error(`--src: ${srcResolved.error}`);
                source = srcResolved;
            } else {
                source = await promptForSource(rl);
            }
            if (cli.resource) {
                const resResolved = await resolveResourcePath(cleanPath(cli.resource));
                if ("error" in resResolved) throw new Error(`--resource: ${resResolved.error}`);
                resourcePath = resResolved.absPath;
            } else {
                resourcePath = await promptForResource(rl);
            }
        } finally {
            rl.close();
        }
    }
    console.log("");

    logTee.dual(
        `${c.head("[translation-diff]")} source=${c.path(source.absPath)} (${source.kind})`,
        `[translation-diff] source=${source.absPath} (${source.kind})`
    );
    logTee.dual(
        `${c.head("[translation-diff]")} resource=${c.path(resourcePath)}`,
        `[translation-diff] resource=${resourcePath}`
    );

    // ---------------------------------------------------------------------
    // Load extractor keys — either from JSON or by running extraction
    // ---------------------------------------------------------------------
    let extractorRaw: FlatKeyMap;
    let extractorConflicts = 0;
    let extractorEmptyKeys: string[] = [];

    if (source.kind === "json") {
        console.log(`${c.label("Loading extractor JSON:")} ${c.path(source.absPath)}`);
        const loaded = await loadKeyMap(source.absPath, "extractor JSON");
        extractorRaw = loaded.raw;
        extractorEmptyKeys = loaded.emptyValueKeys;
        if (loaded.wasLangWrapped && loaded.pickedLang) {
            console.log(`${c.label("  picked lang:")} ${c.value(loaded.pickedLang)}`);
        }
    } else {
        console.log(`${c.label("Running extractor on:")} ${c.path(source.absPath)}`);
        const result = await runExtraction({ src: source.absPath });
        extractorRaw = {};
        for (const [k, v] of result.entries) extractorRaw[k] = v;
        extractorConflicts = result.conflicts.length;
        console.log(
            `  ${c.label("scanned")} ${c.value(result.scannedFiles)} ${c.label("files,")} ${c.label("parsed")} ${c.value(result.parsedFiles)}${c.label(",")} ${c.value(result.keys)} ${c.label("keys (")}${result.conflicts.length > 0 ? c.warn(result.conflicts.length) : c.ok(result.conflicts.length)} ${c.label("conflicts)")}`
        );
    }
    console.log("");

    // ---------------------------------------------------------------------
    // Load resource keys
    // ---------------------------------------------------------------------
    console.log(`${c.label("Loading resource:")} ${c.path(resourcePath)}`);
    const resource = await loadKeyMap(resourcePath, "resource file");
    if (resource.wasLangWrapped) {
        console.log(
            `  ${c.label("picked lang:")} ${c.value(resource.pickedLang ?? "?")}  ${c.label("(available:")} ${resource.availableLangs
                .map((l) => (l === resource.pickedLang ? c.value(l) : c.label(l)))
                .join(c.label(", "))}${c.label(")")}`
        );
    } else {
        console.log(`  ${c.label("flat (no language wrapper)")}`);
    }
    console.log(`  ${c.label("keys in resource[")}${c.value(TARGET_LANG)}${c.label("]:")} ${c.value(Object.keys(resource.raw).length)}`);
    console.log("");

    // ---------------------------------------------------------------------
    // Build present-key sets, treating "" as missing and skipping __dynamic__
    // ---------------------------------------------------------------------
    const extractorKeys = Object.keys(extractorRaw);
    const dynamicKeys = extractorKeys.filter((k) => extractorRaw[k] === DYNAMIC);

    // Effective "present" sets — what we'll diff
    const extractorPresent = new Set<string>();
    for (const k of extractorKeys) {
        const v = extractorRaw[k];
        if (v === DYNAMIC) continue; // skip dynamic
        if (v === "") continue; // empty also treated as missing
        extractorPresent.add(k);
    }
    const resourcePresent = new Set<string>();
    for (const [k, v] of Object.entries(resource.raw)) {
        if (v === "") continue; // empty treated as missing
        resourcePresent.add(k);
    }

    // ---------------------------------------------------------------------
    // Compute diffs
    //   missing_in_resource  = extractor has it, resource doesn't (or is "")
    //   missing_in_extractor = resource has it, extractor doesn't (or is "" / __dynamic__)
    // ---------------------------------------------------------------------
    const missingInResource: FlatKeyMap = {};
    for (const k of extractorPresent) {
        if (!resourcePresent.has(k)) missingInResource[k] = extractorRaw[k];
    }
    const missingInExtractor: FlatKeyMap = {};
    for (const k of resourcePresent) {
        if (!extractorPresent.has(k)) missingInExtractor[k] = resource.raw[k];
    }

    // ---------------------------------------------------------------------
    // Detailed log section — empty-value lists
    // ---------------------------------------------------------------------
    if (resource.emptyValueKeys.length > 0) {
        console.log(
            `${c.warn("Empty-value keys in resource")} ${c.label("(treated as missing):")} ${c.value(resource.emptyValueKeys.length)}`
        );
        for (const k of resource.emptyValueKeys.sort()) {
            console.log(`  ${c.label("-")} ${k}`);
        }
        console.log("");
    }
    if (extractorEmptyKeys.length > 0) {
        console.log(
            `${c.warn("Empty-value keys in extractor JSON")} ${c.label("(treated as missing):")} ${c.value(extractorEmptyKeys.length)}`
        );
        for (const k of extractorEmptyKeys.sort()) {
            console.log(`  ${c.label("-")} ${k}`);
        }
        console.log("");
    }
    if (dynamicKeys.length > 0) {
        console.log(
            `${c.label("Skipped from comparison —")} ${c.warn("__dynamic__")} ${c.label("keys in extractor:")} ${c.value(dynamicKeys.length)}`
        );
    }

    // ---------------------------------------------------------------------
    // Write the two output JSON files (sorted alphabetically)
    // ---------------------------------------------------------------------
    const sortedObject = (m: FlatKeyMap): FlatKeyMap => {
        const out: FlatKeyMap = {};
        for (const k of Object.keys(m).sort()) out[k] = m[k];
        return out;
    };
    const wrap = (m: FlatKeyMap): Record<string, FlatKeyMap> => ({ [TARGET_LANG]: sortedObject(m) });

    await fs.writeFile(missingInResourcePath, JSON.stringify(wrap(missingInResource), null, 2) + "\n", "utf8");
    await fs.writeFile(missingInExtractorPath, JSON.stringify(wrap(missingInExtractor), null, 2) + "\n", "utf8");

    // ---------------------------------------------------------------------
    // Summary
    // ---------------------------------------------------------------------
    const labels = ["Extractor keys", "Resource keys", "Dynamic skipped", "Missing in resource", "Missing in extractor", "Output dir"];
    const pad = Math.max(...labels.map((l) => l.length));
    const stat = (label: string, value: string) => `${c.label(label.padEnd(pad) + " :")} ${value}`;

    console.log("");
    console.log(stat("Extractor keys", c.value(extractorKeys.length)));
    console.log(stat("Resource keys", c.value(Object.keys(resource.raw).length)));
    if (extractorConflicts > 0) {
        console.log(stat("Extractor conflicts", c.warn(extractorConflicts)));
    }
    console.log(stat("Dynamic skipped", c.value(dynamicKeys.length)));
    console.log(
        stat(
            "Missing in resource",
            `${Object.keys(missingInResource).length > 0 ? c.warn(Object.keys(missingInResource).length) : c.ok(0)}  ${c.label("(in extractor, not in resource)")}`
        )
    );
    console.log(
        stat(
            "Missing in extractor",
            `${Object.keys(missingInExtractor).length > 0 ? c.warn(Object.keys(missingInExtractor).length) : c.ok(0)}  ${c.label("(in resource, not in extractor)")}`
        )
    );
    console.log(stat("Output dir", c.path(path.relative(process.cwd(), runDir))));
    console.log(`  ${c.label("├─")} ${c.path("missing_in_resource.json")}`);
    console.log(`  ${c.label("├─")} ${c.path("missing_in_extractor.json")}`);
    console.log(`  ${c.label("└─")} ${c.path(path.basename(logAbs))}`);

    await logTee.teardown();
}

main().catch((err) => {
    console.error(`${ansi.red}${ansi.bold}[fatal]${ansi.reset}`, err);
    process.exit(1);
});
