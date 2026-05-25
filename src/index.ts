/* eslint-disable @typescript-eslint/no-explicit-any */
// cSpell:ignore quasis
//
// translation-extractor — scan any React/Next.js project for translation
// keys + default values and emit a single JSON file.
//
// AST-based (Babel), no regex matching. Point it at any --src directory
// and it writes --out.
//
//   npx tsx src/index.ts --src /path/to/other-project/src --out ./out.json --lang en
//   yarn extract -- --src /path/to/other-project/src --out ./out.json

import { parse } from "@babel/parser";
import _traverse, { NodePath } from "@babel/traverse";
import * as t from "@babel/types";
import fg from "fast-glob";
import fs from "node:fs/promises";
import { createWriteStream, WriteStream } from "node:fs";
import os from "node:os";
import path from "node:path";
import { format as formatInspect } from "node:util";

// ESM/CJS interop for @babel/traverse default export
const traverse = ((_traverse as any).default ?? _traverse) as typeof _traverse;

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

interface CliOptions {
    src: string;
    out: string | null; // null => auto-name inside outputDir
    outputDir: string;
    logDir: string;
    noLog: boolean;
    lang: string;
    includeDynamic: boolean;
    includeMissing: boolean;
    failOnConflict: boolean;
    pretty: boolean;
    debug: boolean;
}

function parseArgs(argv: string[]): CliOptions {
    const opts: CliOptions = {
        src: ".",
        out: null,
        outputDir: "./output",
        logDir: "./logs",
        noLog: false,
        lang: "en",
        includeDynamic: true,
        includeMissing: true,
        failOnConflict: false,
        pretty: true,
        debug: false,
    };

    const readBool = (raw: string | undefined, fallback: boolean) => {
        if (raw === undefined) return true; // bare flag => true
        if (raw === "true" || raw === "1" || raw === "yes") return true;
        if (raw === "false" || raw === "0" || raw === "no") return false;
        return fallback;
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (!arg.startsWith("--")) continue;

        const [flagRaw, eqVal] = arg.includes("=") ? arg.split(/=(.+)/) : [arg, undefined];
        const flag = flagRaw.slice(2);
        const peek = eqVal !== undefined ? eqVal : argv[i + 1];
        const consumeStr = () => {
            if (eqVal !== undefined) return eqVal;
            i++;
            return argv[i];
        };

        switch (flag) {
            case "src":
                opts.src = consumeStr();
                break;
            case "out":
                opts.out = consumeStr();
                break;
            case "output-dir":
                opts.outputDir = consumeStr();
                break;
            case "log-dir":
                opts.logDir = consumeStr();
                break;
            case "no-log":
                opts.noLog = readBool(peek, true);
                if (eqVal === undefined && peek && (peek === "true" || peek === "false")) i++;
                break;
            case "lang":
                opts.lang = consumeStr();
                break;
            case "include-dynamic":
                opts.includeDynamic = readBool(peek, true);
                if (eqVal === undefined && peek && (peek === "true" || peek === "false")) i++;
                break;
            case "include-missing":
                opts.includeMissing = readBool(peek, true);
                if (eqVal === undefined && peek && (peek === "true" || peek === "false")) i++;
                break;
            case "fail-on-conflict":
                opts.failOnConflict = readBool(peek, false);
                if (eqVal === undefined && peek && (peek === "true" || peek === "false")) i++;
                break;
            case "pretty":
                opts.pretty = readBool(peek, true);
                if (eqVal === undefined && peek && (peek === "true" || peek === "false")) i++;
                break;
            case "debug":
                opts.debug = readBool(peek, true);
                if (eqVal === undefined && peek && (peek === "true" || peek === "false")) i++;
                break;
            case "help":
            case "h":
                printHelpAndExit();
            default:
                console.warn(`${ansi.yellow}[warn]${ansi.reset} unknown flag: --${flag}`);
        }
    }

    return opts;
}

function printHelpAndExit(): never {
    console.log(`translation-extractor — scan a project for translation keys

Usage:
  npx tsx src/index.ts [options]
  yarn extract -- [options]

Options:
  --src <path>              Root directory to scan (default ".")
  --out <path>              Output JSON file (overrides --output-dir)
  --output-dir <path>       Directory for auto-named output (default "./output")
  --log-dir <path>          Directory for run logs (default "./logs")
  --no-log                  Disable writing the per-run log file
  --lang <code>             Top-level language key (default "en")
  --include-dynamic <bool>  Emit dynamic keys with "__dynamic__" value (default true)
  --include-missing <bool>  Emit "__missing_default__" for keys w/o fallback (default true)
  --fail-on-conflict <bool> Exit 1 if duplicate keys conflict (default false)
  --pretty <bool>           Pretty-print output JSON (default true)
  --debug <bool>            Verbose logs; parse files >1 MB (default false)

Colors are auto-enabled when stdout is a TTY. To disable, set
NO_COLOR=1 in your environment. Log files always strip color codes.

When --out is omitted, output is written to:
  <output-dir>/{timestamp}_translation_extractor.json
Logs are always written (unless --no-log) to:
  <log-dir>/{timestamp}_translation_extractor.log
Timestamp format: DD_mon_HH_MM_SSam|pm  (e.g. 10_may_11_52_30pm)
`);
    process.exit(0);
}

// ---------------------------------------------------------------------------
// Constants / sentinels
// ---------------------------------------------------------------------------

export const DYNAMIC = "__dynamic__";
export const MISSING = "__missing_default__";
const MAX_FILE_BYTES = 1_000_000;

// JSX attribute names treated as translation-key carriers. Match any element
// (Trans, TransHtml, TransText, or custom) that has one of these attributes.
const LOCAL_KEY_ATTR_NAMES: ReadonlySet<string> = new Set(["localKey", "localeKey"]);

const SHORT_MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// ---------------------------------------------------------------------------
// Terminal colors — opt-out via NO_COLOR env var or non-TTY stdout.
// ---------------------------------------------------------------------------

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

const ANSI_RE = /\x1b\[[0-9;]*m/g;
const stripAnsi = (s: string) => s.replace(ANSI_RE, "");

export const ansi = {
    reset: USE_COLOR ? "\x1b[0m" : "",
    bold: USE_COLOR ? "\x1b[1m" : "",
    dim: USE_COLOR ? "\x1b[2m" : "",
    red: USE_COLOR ? "\x1b[31m" : "",
    green: USE_COLOR ? "\x1b[32m" : "",
    yellow: USE_COLOR ? "\x1b[33m" : "",
    blue: USE_COLOR ? "\x1b[34m" : "",
    magenta: USE_COLOR ? "\x1b[35m" : "",
    cyan: USE_COLOR ? "\x1b[36m" : "",
};

export const c = {
    label: (s: string) => `${ansi.dim}${s}${ansi.reset}`,
    value: (s: string | number) => `${ansi.bold}${s}${ansi.reset}`,
    ok: (s: string | number) => `${ansi.green}${s}${ansi.reset}`,
    warn: (s: string | number) => `${ansi.yellow}${s}${ansi.reset}`,
    err: (s: string | number) => `${ansi.red}${s}${ansi.reset}`,
    path: (s: string) => `${ansi.cyan}${s}${ansi.reset}`,
    key: (s: string) => `${ansi.bold}${ansi.magenta}${s}${ansi.reset}`,
    head: (s: string) => `${ansi.dim}${s}${ansi.reset}`,
};

/**
 * Builds a human-readable timestamp like "10_may_11_52_30pm".
 * Format: DD_mon_HH_MM_SS{am|pm} in local time.
 */
export function formatTimestamp(d: Date = new Date()): string {
    const dd = String(d.getDate()).padStart(2, "0");
    const mon = SHORT_MONTHS[d.getMonth()];
    let h = d.getHours();
    const ampm = h >= 12 ? "pm" : "am";
    h = h % 12;
    if (h === 0) h = 12;
    const hh = String(h).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    return `${dd}_${mon}_${hh}_${mm}_${ss}${ampm}`;
}

export interface LogTee {
    /**
     * Restores the original console methods and closes the underlying file
     * stream.
     */
    teardown: () => Promise<void>;
    /**
     * Writes one string to the console (using the original, untee'd method)
     * and a separate, plain string to the log file. Use when the console and
     * log views should differ — e.g. relative paths in the terminal but full
     * absolute paths in the log file for clickability and unambiguity.
     */
    dual: (consoleLine: string, logLine: string) => void;
}

/**
 * Tees console.log / console.warn / console.error into a write stream so the
 * file mirrors everything the user sees in the terminal.
 */
export function setupLogTee(stream: WriteStream): LogTee {
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;

    const tee =
        (orig: (...a: any[]) => void) =>
        (...args: any[]) => {
            orig(...args);
            stream.write(stripAnsi(formatInspect(...args)) + "\n");
        };

    console.log = tee(origLog);
    console.warn = tee(origWarn);
    console.error = tee(origError);

    return {
        teardown: async () => {
            console.log = origLog;
            console.warn = origWarn;
            console.error = origError;
            await new Promise<void>((resolve) => stream.end(resolve));
        },
        dual: (consoleLine: string, logLine: string) => {
            origLog(consoleLine);
            stream.write(logLine + "\n");
        },
    };
}

const IGNORE_DIRS = [
    "**/node_modules/**",
    "**/.git/**",
    "**/.next/**",
    "**/dist/**",
    "**/build/**",
    "**/coverage/**",
    "**/public/**",
    "**/vendor/**",
    "**/*.generated.*",
];

// ---------------------------------------------------------------------------
// Translation registry
// ---------------------------------------------------------------------------

export interface Location {
    file: string;
    line: number;
}

export interface Entry {
    value: string;
    location: Location;
}

export interface Conflict {
    key: string;
    kept: Entry;
    seen: Entry;
}

class Registry {
    private map = new Map<string, Entry>();
    private conflictsList: Conflict[] = [];
    staticCount = 0;
    dynamicCount = 0;
    missingCount = 0;

    add(key: string, value: string, location: Location) {
        const existing = this.map.get(key);
        if (!existing) {
            this.map.set(key, { value, location });
            this.tallyAdd(value);
            return;
        }
        if (existing.value === value) return; // silent dedupe

        // Conflict — prefer "better" value (non-sentinel beats sentinel),
        // but spec says "keep first discovered". We keep first.
        this.conflictsList.push({
            key,
            kept: existing,
            seen: { value, location },
        });
    }

    private tallyAdd(value: string) {
        if (value === DYNAMIC) this.dynamicCount++;
        else if (value === MISSING) this.missingCount++;
        else this.staticCount++;
    }

    entries(): Array<[string, string]> {
        return Array.from(this.map.entries())
            .map(([k, v]) => [k, v.value] as [string, string])
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    }

    get size() {
        return this.map.size;
    }
    get conflicts() {
        return this.conflictsList;
    }
}

// ---------------------------------------------------------------------------
// Helpers — static string / template key extraction
// ---------------------------------------------------------------------------

/**
 * Returns the static string value of a node, or null if it cannot be
 * determined at compile time. Handles StringLiteral and TemplateLiteral with
 * no expressions.
 */
function getStaticString(node: t.Node | null | undefined): string | null {
    if (!node) return null;
    if (t.isStringLiteral(node)) return node.value;
    if (t.isTemplateLiteral(node) && node.expressions.length === 0) {
        return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join("");
    }
    return null;
}

/**
 * Reconstructs a key from a StringLiteral or TemplateLiteral node.
 * - StringLiteral => exact string, not dynamic
 * - TemplateLiteral => reassembled with `${slug}` / `${a.b}` verbatim,
 *   anything else becomes `${__expr__}`. Marked dynamic if any expression.
 * Returns null if node is unsupported.
 */
function getKeyFromNode(node: t.Node | null | undefined): { key: string; isDynamic: boolean } | null {
    if (!node) return null;

    if (t.isStringLiteral(node)) {
        return { key: node.value, isDynamic: false };
    }

    if (t.isTemplateLiteral(node)) {
        let key = "";
        for (let i = 0; i < node.quasis.length; i++) {
            const q = node.quasis[i];
            key += q.value.cooked ?? q.value.raw;
            if (i < node.expressions.length) {
                const expr = node.expressions[i];
                key += `\${${reconstructExpression(expr)}}`;
            }
        }
        return { key, isDynamic: node.expressions.length > 0 };
    }

    return null;
}

/**
 * Reconstructs an inline `${...}` expression as text. Only Identifier and
 * simple MemberExpression chains (a.b.c, no computed/non-identifier parts)
 * are preserved verbatim; anything else is collapsed to "__expr__".
 */
function reconstructExpression(node: t.Node): string {
    if (t.isIdentifier(node)) return node.name;
    if (t.isMemberExpression(node)) {
        const serialized = serializeSimpleMember(node);
        return serialized ?? "__expr__";
    }
    return "__expr__";
}

function serializeSimpleMember(node: t.MemberExpression): string | null {
    if (node.computed) return null;
    if (!t.isIdentifier(node.property)) return null;
    if (t.isIdentifier(node.object)) {
        return `${node.object.name}.${node.property.name}`;
    }
    if (t.isMemberExpression(node.object)) {
        const inner = serializeSimpleMember(node.object);
        return inner ? `${inner}.${node.property.name}` : null;
    }
    return null;
}

/**
 * Looks up a named property on an ObjectExpression. Returns:
 *   - { kind: "static",   value }       — property is a static string
 *   - { kind: "nonstatic" }              — property exists but value is not static
 *   - null                                — property is not present
 */
function getObjectPropertyValue(
    obj: t.ObjectExpression,
    propertyName: string
): { kind: "static"; value: string } | { kind: "nonstatic" } | null {
    for (const prop of obj.properties) {
        if (!t.isObjectProperty(prop)) continue;
        if (prop.computed) continue;
        const k = prop.key;
        const matches =
            (t.isIdentifier(k) && k.name === propertyName) || (t.isStringLiteral(k) && k.value === propertyName);
        if (!matches) continue;

        const staticVal = getStaticString(prop.value as t.Node);
        if (staticVal !== null) return { kind: "static", value: staticVal };
        return { kind: "nonstatic" };
    }
    return null;
}

// ---------------------------------------------------------------------------
// JSX serialization
// ---------------------------------------------------------------------------

/**
 * Normalizes JSX text — decodes a small set of common HTML entities and
 * collapses internal whitespace runs. Note: JSX text is not the same as
 * raw HTML, but tools that author keys often use `&amp;` etc. so we decode.
 */
function normalizeWhitespace(text: string): string {
    return decodeEntities(text).replace(/\s+/g, " ").trim();
}

function decodeEntities(text: string): string {
    return text
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&apos;/g, "'")
        .replace(/&nbsp;/g, " ");
}

interface SerializedChildren {
    value: string;
    isDynamic: boolean;
    isEmpty: boolean;
}

function getJSXChildrenText(children: Array<t.Node>): SerializedChildren {
    let out = "";
    let isDynamic = false;
    let sawAnyVisible = false;

    for (const child of children) {
        if (t.isJSXText(child)) {
            const normalized = normalizeWhitespace(child.value);
            if (normalized.length === 0) {
                // pure whitespace between elements — preserve as a single space
                // if we're between visible siblings
                if (sawAnyVisible) out += " ";
                continue;
            }
            // Preserve a leading/trailing space if the raw text had any whitespace
            // adjacent to other content (so "Hello " + <strong>world</strong> stays correct).
            const leftPad = /^\s/.test(child.value) && sawAnyVisible ? " " : "";
            const rightPad = /\s$/.test(child.value) ? " " : "";
            out += leftPad + normalized + rightPad;
            sawAnyVisible = true;
            continue;
        }

        if (t.isJSXExpressionContainer(child)) {
            const expr = child.expression;
            if (t.isJSXEmptyExpression(expr)) continue;
            const staticVal = getStaticString(expr);
            if (staticVal !== null) {
                out += staticVal;
                sawAnyVisible = true;
                continue;
            }
            isDynamic = true;
            continue;
        }

        if (t.isJSXElement(child)) {
            const serialized = serializeJSXElement(child);
            if (serialized.isDynamic) {
                isDynamic = true;
                continue;
            }
            out += serialized.value;
            sawAnyVisible = true;
            continue;
        }

        if (t.isJSXFragment(child)) {
            const inner = getJSXChildrenText(child.children);
            if (inner.isDynamic) {
                isDynamic = true;
                continue;
            }
            out += inner.value;
            if (!inner.isEmpty) sawAnyVisible = true;
            continue;
        }

        // JSXSpreadChild or anything else we can't reason about
        isDynamic = true;
    }

    // Collapse any double-spaces introduced by adjacent padding
    out = out.replace(/\s+/g, " ").trim();

    return { value: out, isDynamic, isEmpty: out.length === 0 };
}

function getJSXElementTagName(el: t.JSXElement): string | null {
    const name = el.openingElement.name;
    if (t.isJSXIdentifier(name)) return name.name;
    if (t.isJSXMemberExpression(name)) {
        const parts: string[] = [];
        let cur: t.JSXMemberExpression | t.JSXIdentifier = name;
        while (t.isJSXMemberExpression(cur)) {
            parts.unshift(cur.property.name);
            cur = cur.object as t.JSXMemberExpression | t.JSXIdentifier;
        }
        if (t.isJSXIdentifier(cur)) parts.unshift(cur.name);
        return parts.join(".");
    }
    return null;
}

function serializeJSXElement(el: t.JSXElement): { value: string; isDynamic: boolean } {
    const tag = getJSXElementTagName(el);
    if (!tag) return { value: "", isDynamic: true };

    // Serialize attributes: only static string-valued attributes are included.
    // If any attribute is non-static (expression / spread) we mark dynamic.
    let attrStr = "";
    for (const attr of el.openingElement.attributes) {
        if (t.isJSXSpreadAttribute(attr)) return { value: "", isDynamic: true };
        if (!t.isJSXAttribute(attr)) return { value: "", isDynamic: true };

        const aName = t.isJSXIdentifier(attr.name) ? attr.name.name : null;
        if (!aName) return { value: "", isDynamic: true };

        if (attr.value === null || attr.value === undefined) {
            attrStr += ` ${aName}`;
            continue;
        }
        if (t.isStringLiteral(attr.value)) {
            attrStr += ` ${aName}="${escapeAttr(attr.value.value)}"`;
            continue;
        }
        if (t.isJSXExpressionContainer(attr.value)) {
            const expr = attr.value.expression;
            if (t.isJSXEmptyExpression(expr)) continue;
            const staticVal = getStaticString(expr);
            if (staticVal !== null) {
                attrStr += ` ${aName}="${escapeAttr(staticVal)}"`;
                continue;
            }
            return { value: "", isDynamic: true };
        }
        return { value: "", isDynamic: true };
    }

    if (el.openingElement.selfClosing || el.children.length === 0) {
        return { value: `<${tag}${attrStr} />`, isDynamic: false };
    }

    const inner = getJSXChildrenText(el.children);
    if (inner.isDynamic) return { value: "", isDynamic: true };

    return { value: `<${tag}${attrStr}>${inner.value}</${tag}>`, isDynamic: false };
}

function escapeAttr(s: string): string {
    return s.replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Extraction — per-file walk
// ---------------------------------------------------------------------------

interface ExtractionStats {
    parsedFiles: number;
    skippedFiles: number;
    parseErrorFiles: number;
}

function lineOf(node: t.Node): number {
    return node.loc?.start.line ?? 0;
}

interface ExtractedRecord {
    key: string;
    value: string;
    line: number;
}

function extractFromFile(filePath: string, source: string, opts: CliOptions): ExtractedRecord[] {
    let ast: t.File;
    try {
        ast = parse(source, {
            sourceType: "unambiguous",
            allowReturnOutsideFunction: true,
            allowAwaitOutsideFunction: true,
            errorRecovery: true,
            plugins: [
                "typescript",
                "jsx",
                "decorators-legacy",
                "classProperties",
                "objectRestSpread",
                "optionalChaining",
                "nullishCoalescingOperator",
                "importMeta",
            ],
        });
    } catch (err) {
        if (opts.debug) console.warn(`${c.err("[parse-error]")} ${c.path(filePath)}: ${(err as Error).message}`);
        throw err;
    }

    const records: ExtractedRecord[] = [];

    // CallExpressions that have already been emitted by the LogicalExpression
    // visitor — used to suppress double-emit in the CallExpression visitor.
    const handledCalls = new WeakSet<t.CallExpression>();

    const addEntry = (key: string, value: string, isDynamicKey: boolean, node: t.Node) => {
        // Dynamic key always forces dynamic value.
        const effectiveValue = isDynamicKey ? DYNAMIC : value;

        if (effectiveValue === DYNAMIC && !opts.includeDynamic) return;
        if (effectiveValue === MISSING && !opts.includeMissing) return;

        records.push({ key, value: effectiveValue, line: lineOf(node) });
    };

    /**
     * Returns true if a CallExpression matches our `t(...)` shape: callee is a
     * bare Identifier named "t" with at least one argument that's a literal
     * or template literal.
     */
    function isTCall(call: t.CallExpression): boolean {
        if (!t.isIdentifier(call.callee) || call.callee.name !== "t") return false;
        const first = call.arguments[0];
        if (!first) return false;
        return t.isStringLiteral(first) || t.isTemplateLiteral(first);
    }

    /**
     * Extracts key + default from a t(...) call. The `externalFallback` is
     * the right-hand side of an enclosing `t(...) || "literal"`, if any.
     */
    function handleTCall(call: t.CallExpression, externalFallback: string | null) {
        const first = call.arguments[0] as t.Node;
        const keyInfo = getKeyFromNode(first);
        if (!keyInfo) return;

        let value: string;

        const second = call.arguments[1];
        if (second && t.isObjectExpression(second)) {
            const prop = getObjectPropertyValue(second, "__default__");
            if (prop && prop.kind === "static") {
                value = prop.value;
            } else if (prop && prop.kind === "nonstatic") {
                value = DYNAMIC;
            } else if (externalFallback !== null) {
                value = externalFallback;
            } else {
                value = MISSING;
            }
        } else if (externalFallback !== null) {
            value = externalFallback;
        } else {
            value = MISSING;
        }

        addEntry(keyInfo.key, value, keyInfo.isDynamic, call);
    }

    traverse(ast, {
        // Handle `t("k") || "fallback"` BEFORE the inner CallExpression visitor sees it.
        LogicalExpression(path: NodePath<t.LogicalExpression>) {
            const node = path.node;
            if (node.operator !== "||") return;
            if (!t.isCallExpression(node.left)) return;
            if (!isTCall(node.left)) return;

            const fallback = getStaticString(node.right);
            if (fallback === null) return; // non-static fallback: let the CallExpression handler emit __missing_default__

            handleTCall(node.left, fallback);
            handledCalls.add(node.left);
        },

        CallExpression(path: NodePath<t.CallExpression>) {
            const node = path.node;
            if (handledCalls.has(node)) return;
            if (!isTCall(node)) return;
            handleTCall(node, null);
        },

        JSXOpeningElement(path: NodePath<t.JSXOpeningElement>) {
            const openingEl = path.node;

            // Find a localKey / localeKey attribute (first match wins).
            let localKeyAttr: t.JSXAttribute | null = null;
            for (const attr of openingEl.attributes) {
                if (!t.isJSXAttribute(attr)) continue;
                if (!t.isJSXIdentifier(attr.name)) continue;
                if (!LOCAL_KEY_ATTR_NAMES.has(attr.name.name)) continue;
                localKeyAttr = attr;
                break;
            }
            if (!localKeyAttr || !localKeyAttr.value) return;

            // Resolve the key node
            let keyNode: t.Node | null = null;
            if (t.isStringLiteral(localKeyAttr.value)) {
                keyNode = localKeyAttr.value;
            } else if (t.isJSXExpressionContainer(localKeyAttr.value)) {
                const expr = localKeyAttr.value.expression;
                if (!t.isJSXEmptyExpression(expr)) keyNode = expr;
            }

            const keyInfo = getKeyFromNode(keyNode);
            if (!keyInfo) return;

            // Resolve the children of the parent JSXElement
            const parent = path.parent;
            const children = t.isJSXElement(parent) ? parent.children : [];

            let value: string;
            if (openingEl.selfClosing || children.length === 0) {
                value = MISSING;
            } else {
                const serialized = getJSXChildrenText(children);
                if (serialized.isEmpty) value = MISSING;
                else if (serialized.isDynamic) value = DYNAMIC;
                else value = serialized.value;
            }

            addEntry(keyInfo.key, value, keyInfo.isDynamic, openingEl);
        },
    });

    return records;
}

// ---------------------------------------------------------------------------
// Programmatic extraction API — used by main() and external tools (e.g. diff).
// ---------------------------------------------------------------------------

export interface ExtractionRunOptions {
    /** Absolute or relative path to the directory to scan. */
    src: string;
    /** Emit keys with dynamic templates / dynamic JSX children. Default true. */
    includeDynamic?: boolean;
    /** Emit `__missing_default__` for keys with no static fallback. Default true. */
    includeMissing?: boolean;
    /** Verbose per-file logs to console.warn / console.log. Default false. */
    debug?: boolean;
}

export interface ExtractionRunResult {
    /** Alphabetically sorted [key, value] pairs after dedupe + first-wins merge. */
    entries: Array<[string, string]>;
    /** Conflicts found during the merge — same key with different values. */
    conflicts: Conflict[];
    scannedFiles: number;
    parsedFiles: number;
    skippedFiles: number;
    parseErrorFiles: number;
    keys: number;
    staticCount: number;
    dynamicCount: number;
    missingCount: number;
}

/**
 * Pure programmatic extraction: scans the given source directory, parses each
 * matching file, and returns a deterministic result. Does not write any files
 * and does not print stats; emits debug warnings via console.* only when
 * `opts.debug` is true. The caller decides what to do with the result.
 */
export async function runExtraction(opts: ExtractionRunOptions): Promise<ExtractionRunResult> {
    const srcAbs = path.resolve(opts.src);
    const includeDynamic = opts.includeDynamic !== false;
    const includeMissing = opts.includeMissing !== false;
    const debug = opts.debug === true;

    // Shape we pass into extractFromFile — same as CliOptions but only the
    // fields extractFromFile actually reads.
    const fileOpts = {
        includeDynamic,
        includeMissing,
        debug,
    } as unknown as CliOptions;

    const files = await fg(["**/*.{ts,tsx,js,jsx}"], {
        cwd: srcAbs,
        absolute: true,
        ignore: IGNORE_DIRS,
        dot: false,
        followSymbolicLinks: false,
    });
    files.sort();

    const registry = new Registry();
    let skippedFiles = 0;
    let parsedFiles = 0;
    let parseErrorFiles = 0;
    const perFileRecords: (ExtractedRecord[] | null)[] = new Array(files.length).fill(null);

    const concurrency = Math.max(1, os.cpus().length);
    let cursor = 0;

    const worker = async () => {
        while (true) {
            const i = cursor++;
            if (i >= files.length) return;
            const file = files[i];

            let size: number;
            try {
                const st = await fs.stat(file);
                size = st.size;
            } catch (err) {
                if (debug) console.warn(`${c.warn("[stat-error]")} ${c.path(file)}: ${(err as Error).message}`);
                skippedFiles++;
                continue;
            }

            if (size > MAX_FILE_BYTES && !debug) {
                skippedFiles++;
                continue;
            }

            let source: string;
            try {
                source = await fs.readFile(file, "utf8");
            } catch (err) {
                if (debug) console.warn(`${c.warn("[read-error]")} ${c.path(file)}: ${(err as Error).message}`);
                skippedFiles++;
                continue;
            }

            try {
                perFileRecords[i] = extractFromFile(file, source, fileOpts);
                parsedFiles++;
                if (debug) console.log(`${c.ok("[parsed]")} ${c.path(path.relative(process.cwd(), file))}`);
            } catch {
                parseErrorFiles++;
            }
        }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    // Merge in sorted file order — deterministic conflict resolution.
    for (let i = 0; i < files.length; i++) {
        const recs = perFileRecords[i];
        if (!recs) continue;
        const file = files[i];
        for (const r of recs) {
            registry.add(r.key, r.value, { file, line: r.line });
        }
    }

    return {
        entries: registry.entries(),
        conflicts: registry.conflicts,
        scannedFiles: files.length,
        parsedFiles,
        skippedFiles,
        parseErrorFiles,
        keys: registry.size,
        staticCount: registry.staticCount,
        dynamicCount: registry.dynamicCount,
        missingCount: registry.missingCount,
    };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const startedAt = new Date();
    const timestamp = formatTimestamp(startedAt);

    const srcAbs = path.resolve(opts.src);

    // Resolve output path: explicit --out wins; otherwise auto-name in --output-dir.
    let outAbs: string;
    if (opts.out !== null) {
        outAbs = path.resolve(opts.out);
    } else {
        const outDirAbs = path.resolve(opts.outputDir);
        await fs.mkdir(outDirAbs, { recursive: true });
        outAbs = path.join(outDirAbs, `${timestamp}_translation_extractor.json`);
    }

    // Open log file (unless disabled) and tee console output into it.
    let logTee: LogTee | null = null;
    let logAbs: string | null = null;
    if (!opts.noLog) {
        const logDirAbs = path.resolve(opts.logDir);
        await fs.mkdir(logDirAbs, { recursive: true });
        logAbs = path.join(logDirAbs, `${timestamp}_translation_extractor.log`);
        const stream = createWriteStream(logAbs, { flags: "a" });
        logTee = setupLogTee(stream);
        const tag = c.head("[translation-extractor]");
        console.log(`${tag} run started ${c.label(startedAt.toISOString())}`);
        console.log(`${tag} src=${c.path(srcAbs)}`);
        console.log(`${tag} out=${c.path(outAbs)}`);
        console.log(`${tag} log=${c.path(logAbs)}`);
        console.log("");
    }

    const result = await runExtraction({
        src: srcAbs,
        includeDynamic: opts.includeDynamic,
        includeMissing: opts.includeMissing,
        debug: opts.debug,
    });

    // Report conflicts. Console gets short relative paths + color; the log
    // file gets full absolute paths so they're clickable and unambiguous when
    // opened later. Falls back to the standard tee'd console when there is no
    // log file (--no-log).
    if (result.conflicts.length > 0) {
        const emit = (consoleLine: string, logLine: string) => {
            if (logTee) logTee.dual(consoleLine, logLine);
            else console.warn(consoleLine);
        };

        if (logTee) logTee.dual("", "");
        else console.log("");

        for (const conf of result.conflicts) {
            const keptAbs = conf.kept.location.file;
            const seenAbs = conf.seen.location.file;
            const keptRel = path.relative(process.cwd(), keptAbs);
            const seenRel = path.relative(process.cwd(), seenAbs);
            const keptLine = conf.kept.location.line;
            const seenLine = conf.seen.location.line;
            const keptVal = JSON.stringify(conf.kept.value);
            const seenVal = JSON.stringify(conf.seen.value);

            emit(
                `${c.err("CONFLICT")}  ${c.key(conf.key)}`,
                `CONFLICT  ${conf.key}`
            );
            emit(
                `  ${c.ok("kept:")}  ${keptVal}  ${c.label(`(${keptRel}:${keptLine})`)}`,
                `  kept:  ${keptVal}  (${keptAbs}:${keptLine})`
            );
            emit(
                `  ${c.warn("seen:")}  ${seenVal}  ${c.label(`(${seenRel}:${seenLine})`)}`,
                `  seen:  ${seenVal}  (${seenAbs}:${seenLine})`
            );
        }

        if (logTee) logTee.dual("", "");
        else console.log("");
    }

    // Build the output JSON
    const langObj: Record<string, string> = {};
    for (const [k, v] of result.entries) langObj[k] = v;
    const output: Record<string, Record<string, string>> = { [opts.lang]: langObj };

    const json = opts.pretty ? JSON.stringify(output, null, 2) + "\n" : JSON.stringify(output);
    await fs.mkdir(path.dirname(outAbs), { recursive: true });
    await fs.writeFile(outAbs, json, "utf8");

    // Stats — labels right-padded to the width of the longest label so the
    // colons line up. Width is computed from only the labels that will print.
    const skippedNum = result.skippedFiles > 0 ? c.warn(result.skippedFiles) : c.value(result.skippedFiles);
    const skipNote =
        result.skippedFiles > 0 ? c.label(" (too large or unreadable; rerun with --debug to include)") : "";
    const conflictsNum =
        result.conflicts.length > 0 ? c.warn(result.conflicts.length) : c.ok(result.conflicts.length);
    const parseErrorsNum = c.err(result.parseErrorFiles);

    const labels = ["Scanned", "Parsed", "Skipped", "Keys", "Conflicts", "Output"];
    if (result.parseErrorFiles > 0) labels.push("Parse errors");
    if (logAbs) labels.push("Log");
    const pad = Math.max(...labels.map((l) => l.length));
    const stat = (label: string, value: string) => `${c.label(label.padEnd(pad) + " :")} ${value}`;

    console.log(stat("Scanned", `${c.value(result.scannedFiles)} ${c.label("files")}`));
    console.log(stat("Parsed", c.value(result.parsedFiles)));
    if (result.parseErrorFiles > 0) console.log(stat("Parse errors", parseErrorsNum));
    console.log(stat("Skipped", `${skippedNum}${skipNote}`));
    console.log(
        stat(
            "Keys",
            `${c.value(result.keys)}  ${c.label("(static:")} ${c.value(result.staticCount)}${c.label(", dynamic:")} ${c.value(result.dynamicCount)}${c.label(", missing:")} ${c.value(result.missingCount)}${c.label(")")}`
        )
    );
    console.log(stat("Conflicts", String(conflictsNum)));
    console.log(stat("Output", c.path(path.relative(process.cwd(), outAbs))));
    if (logAbs) console.log(stat("Log", c.path(path.relative(process.cwd(), logAbs))));

    if (logTee) await logTee.teardown();

    if (opts.failOnConflict && result.conflicts.length > 0) {
        process.exit(1);
    }
}

// Only run the CLI when this file is the entry point. Importing it from
// another script (e.g. diff.ts) will not trigger extraction.
const isEntry = (() => {
    try {
        const entry = process.argv[1];
        if (!entry) return false;
        const entryUrl = new URL(`file://${path.resolve(entry)}`).href;
        return import.meta.url === entryUrl;
    } catch {
        return false;
    }
})();

if (isEntry) {
    main().catch((err) => {
        console.error(`${ansi.red}${ansi.bold}[fatal]${ansi.reset}`, err);
        process.exit(1);
    });
}
