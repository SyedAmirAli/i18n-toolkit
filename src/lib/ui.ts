/* eslint-disable @typescript-eslint/no-explicit-any */
//
// Terminal UI primitives — adapted from
//   /home/syedamirali-vm/Desktop/simplelocalize/scripts/lib/ui.ts
// and from the `JsonPretty` class in
//   /home/syedamirali-vm/Desktop/simplelocalize/scripts/generate-translation.ts
//
// Self-contained: doesn't depend on src/index.ts. Reusable by any future
// script that needs a spinner, sticky status footer, multi-line paste input,
// or incremental JSON pretty-printer for streaming LLM responses.
//

// Force synchronous (unbuffered) stdout/stderr so per-token writes and spinner
// updates appear live, even when stdout is a pipe (yarn, tail -f, etc.).
for (const stream of [process.stdout, process.stderr] as const) {
    const handle = (stream as unknown as { _handle?: { setBlocking?: (b: boolean) => void } })._handle;
    if (handle && typeof handle.setBlocking === "function") {
        handle.setBlocking(true);
    }
}

// ---------------------------------------------------------------------------
// Colors
// ---------------------------------------------------------------------------

export const NO_COLOR = Boolean(process.env.NO_COLOR) || !process.stdout.isTTY;

const wrap =
    (code: string) =>
    (s: string | number): string =>
        NO_COLOR ? String(s) : `\x1b[${code}m${s}\x1b[0m`;

export const C = {
    bold: wrap("1"),
    dim: wrap("2"),
    red: wrap("31"),
    green: wrap("32"),
    yellow: wrap("33"),
    blue: wrap("34"),
    magenta: wrap("35"),
    cyan: wrap("36"),
    gray: wrap("90"),
    cyanBold: wrap("1;36"),
    greenBold: wrap("1;32"),
    yellowBold: wrap("1;33"),
    redBold: wrap("1;31"),
};

export const CLR_LINE = "\r\x1b[2K";

/** Renders a horizontal rule of the given width in dim gray. */
export function rule(width = 56): string {
    return C.gray("─".repeat(width));
}

/** Formats a millisecond duration into a human-readable string. */
export function fmtMs(ms: number | undefined): string {
    if (ms === undefined) return C.dim("—");
    if (ms < 1000) return `${ms.toFixed(0)}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
    const m = Math.floor(ms / 60_000);
    const s = Math.floor((ms % 60_000) / 1000);
    return `${m}m${s.toString().padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------
// Spinner
// ---------------------------------------------------------------------------

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class Spinner {
    private timer: NodeJS.Timeout | null = null;
    private frameI = 0;
    private t0 = 0;
    private text = "";
    private running = false;

    start(text: string): void {
        this.stop();
        this.text = text;
        this.t0 = Date.now();
        this.frameI = 0;
        this.running = true;
        this.render();
        this.timer = setInterval(() => this.render(), 80);
    }

    update(text: string): void {
        this.text = text;
        if (this.running) this.render();
    }

    private render(): void {
        const elapsed = ((Date.now() - this.t0) / 1000).toFixed(1);
        const frame = SPINNER_FRAMES[this.frameI] ?? "·";
        this.frameI = (this.frameI + 1) % SPINNER_FRAMES.length;
        process.stdout.write(`${CLR_LINE}${C.cyan(frame)} ${this.text} ${C.dim(`(${elapsed}s)`)}`);
    }

    succeed(text: string): number {
        const elapsedMs = Date.now() - this.t0;
        const elapsed = (elapsedMs / 1000).toFixed(1);
        this.stop();
        process.stdout.write(`${CLR_LINE}${C.green("✓")} ${text} ${C.dim(`(${elapsed}s)`)}\n`);
        return elapsedMs;
    }

    fail(text: string): void {
        const elapsed = ((Date.now() - this.t0) / 1000).toFixed(1);
        this.stop();
        process.stdout.write(`${CLR_LINE}${C.red("✗")} ${text} ${C.dim(`(${elapsed}s)`)}\n`);
    }

    stop(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.running) {
            process.stdout.write(CLR_LINE);
            this.running = false;
        }
    }
}

// ---------------------------------------------------------------------------
// StatusFooter — sticky one-line footer below streaming content
// ---------------------------------------------------------------------------
// Each new content chunk erases the footer first, writes the content, then
// redraws the footer below — but only when the chunk ended with a newline so
// a partial line is never split.

export class StatusFooter {
    private timer: NodeJS.Timeout | null = null;
    private text = "";
    private visible = false;
    private getText: (() => string) | null = null;

    write(text: string, transform?: (s: string) => string): void {
        if (this.visible) {
            process.stdout.write(CLR_LINE);
            this.visible = false;
        }
        process.stdout.write(transform ? transform(text) : text);
        if (text.endsWith("\n")) this.draw();
    }

    setProvider(fn: () => string): void {
        this.getText = fn;
    }

    startTicker(intervalMs: number): void {
        this.stopTicker();
        this.timer = setInterval(() => this.tick(), intervalMs);
    }

    stopTicker(): void {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }

    private tick(): void {
        if (!this.getText) return;
        const next = this.getText();
        if (next === this.text && this.visible) return;
        this.text = next;
        if (this.visible) process.stdout.write(`${CLR_LINE}${next}`);
    }

    private draw(): void {
        if (!this.getText) return;
        this.text = this.getText();
        process.stdout.write(this.text);
        this.visible = true;
    }

    clear(): void {
        if (this.visible) {
            process.stdout.write(CLR_LINE);
            this.visible = false;
        }
    }

    dispose(): void {
        this.stopTicker();
        this.clear();
        this.getText = null;
        this.text = "";
    }
}

// ---------------------------------------------------------------------------
// JsonPretty — incremental pretty-printer for streaming JSON
// ---------------------------------------------------------------------------
// Ollama streams the response as flat JSON (no whitespace). This stateful
// transformer reflows tokens into indented multi-line output as they arrive,
// so the live "Response:" section reads naturally instead of being one giant
// line. The raw stream is still kept (by the caller) for parsing.

export class JsonPretty {
    private started = false;
    private depth = 0;
    private inString = false;
    private escape = false;
    private readonly indent = "  ";

    transform(text: string): string {
        let out = "";
        for (let i = 0; i < text.length; i++) {
            const ch = text[i]!;

            if (!this.started) {
                if (ch === "{" || ch === "[") {
                    this.started = true;
                    this.depth = 1;
                    out += ch + "\n" + this.indent.repeat(this.depth);
                }
                continue;
            }

            if (this.inString) {
                out += ch;
                if (this.escape) {
                    this.escape = false;
                } else if (ch === "\\") {
                    this.escape = true;
                } else if (ch === '"') {
                    this.inString = false;
                }
                continue;
            }

            switch (ch) {
                case '"':
                    this.inString = true;
                    out += ch;
                    break;
                case "{":
                case "[":
                    this.depth++;
                    out += ch + "\n" + this.indent.repeat(this.depth);
                    break;
                case "}":
                case "]":
                    this.depth = Math.max(0, this.depth - 1);
                    out += "\n" + this.indent.repeat(this.depth) + ch;
                    break;
                case ",":
                    out += ",\n" + this.indent.repeat(this.depth);
                    break;
                case ":":
                    out += ": ";
                    break;
                case " ":
                case "\t":
                case "\n":
                case "\r":
                    break;
                default:
                    out += ch;
            }
        }
        return out;
    }
}

// ---------------------------------------------------------------------------
// multilineInput — bracketed-paste-aware multi-line prompt
// ---------------------------------------------------------------------------
// Behavior:
//   - Enter            → submit
//   - Shift+Enter      → insert newline (requires xterm modifyOtherKeys lvl 2)
//   - Bracketed paste  → multi-line paste preserved (no accidental submit)
//   - ←/→/↑/↓          → move cursor; Home/End jump within line
//   - Backspace, Ctrl+U (kill to BOL), Ctrl+K (kill to EOL)
//   - Ctrl+C           → cancel (rejects the promise)
//   - Ctrl+D           → submit (back-compat)
//
// On exit, both terminal modes are explicitly reset so a follow-up inquirer
// (Y/n) prompt sees a clean terminal — empty Enter on (Y/n) defaults to Yes.

export interface MultilineInputOptions {
    title?: string;
    hints?: string[];
    width?: number;
}

export async function multilineInput(opts: MultilineInputOptions = {}): Promise<string> {
    const stdin = process.stdin;
    const stdout = process.stdout;

    if (!stdin.isTTY || !stdout.isTTY) {
        throw new Error("multilineInput requires an interactive TTY.");
    }

    const W = opts.width ?? 64;
    const horiz = "─".repeat(W - 2);
    const top = `╭${horiz}╮`;
    const bot = `╰${horiz}╯`;
    const title = opts.title ?? "Type or paste content";
    const hints = opts.hints ?? [
        "Press Enter to submit · Shift+Enter for a new line",
        "Right-click or Ctrl+Shift+V to paste (newlines preserved)",
        "Press Ctrl+C to cancel",
    ];

    stdout.write(`\n  ${C.cyan(top)}\n`);
    stdout.write(`  ${C.cyan("│")} ${C.bold(title)}\n`);
    for (const h of hints) {
        stdout.write(`  ${C.cyan("│")} ${C.dim("• " + h)}\n`);
    }
    stdout.write(`  ${C.cyan(bot)}\n\n`);

    const INDENT = "  ";
    const PREFIX_DISPLAY = C.cyan("▏") + " ";
    const PREFIX_LEN = 2;

    return new Promise<string>((resolve, reject) => {
        const wasRaw = stdin.isRaw === true;
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding("utf8");

        // Enable xterm modifyOtherKeys lvl 2 so Shift+Enter is reported distinctly,
        // and enable bracketed paste so pasted newlines never look like Enter.
        stdout.write("\x1b[>4;2m");
        stdout.write("\x1b[?2004h");

        let buffer = "";
        let cursorPos = 0;
        let pasting = false;
        let cursorRow = 0;
        let closed = false;

        const cols = (): number => Math.max(20, stdout.columns ?? 80);
        const dispRows = (visibleChars: number): number => {
            if (visibleChars === 0) return 1;
            return Math.max(1, Math.ceil(visibleChars / cols()));
        };

        const cleanup = (): void => {
            if (closed) return;
            closed = true;
            // Order matters: stop bracketed paste BEFORE modifyOtherKeys reset so any
            // in-flight paste end marker is consumed normally; reset modifyOtherKeys
            // explicitly to level 0 (some terminals ignore the bare `\x1b[>4m` form
            // and would keep reporting Enter as `\x1b[27;2;13~`, which then breaks
            // the next inquirer (Y/n) prompt's empty-Enter default).
            stdout.write("\x1b[?2004l");
            stdout.write("\x1b[>4;0m");
            try {
                stdin.setRawMode(wasRaw);
            } catch {
                /* ignore */
            }
            stdin.removeListener("data", onData);
            stdin.pause();
        };

        const render = (final: boolean): void => {
            if (cursorRow > 0) stdout.write(`\x1b[${cursorRow}A`);
            stdout.write("\r\x1b[0J");

            const lines = buffer.split("\n");

            for (let i = 0; i < lines.length; i++) {
                stdout.write(`${INDENT}${PREFIX_DISPLAY}${lines[i]}`);
                if (i < lines.length - 1) stdout.write("\n");
            }

            if (final) {
                stdout.write("\n");
                cursorRow = 0;
                return;
            }

            stdout.write("\n");

            const nLines = lines.length;
            const nChars = buffer.length;
            const statsRaw =
                `${nLines} line${nLines === 1 ? "" : "s"} · ${nChars} char${nChars === 1 ? "" : "s"}` +
                `  · Enter=submit · Shift+Enter=newline · Ctrl+C=cancel`;
            const maxStats = Math.max(20, cols() - INDENT.length - 1);
            const statsVisible = statsRaw.length > maxStats ? statsRaw.slice(0, maxStats - 1) + "…" : statsRaw;
            stdout.write(`${INDENT}${C.dim(statsVisible)}`);

            // Total rows used = sum(buffer line rows) + stats rows.
            let totalRows = 0;
            for (const ln of lines) totalRows += dispRows(INDENT.length + PREFIX_LEN + ln.length);
            const statsRows = dispRows(INDENT.length + statsVisible.length);
            totalRows += statsRows;

            // Find target buffer line/col for the cursor.
            let pos = 0;
            let targetLine = 0;
            let targetCol = 0;
            let found = false;
            for (let i = 0; i < lines.length; i++) {
                const len = lines[i]!.length;
                if (cursorPos <= pos + len) {
                    targetLine = i;
                    targetCol = cursorPos - pos;
                    found = true;
                    break;
                }
                pos += len + 1;
            }
            if (!found) {
                targetLine = lines.length - 1;
                targetCol = lines[targetLine]!.length;
            }

            // Rows above the target line.
            let rowsAbove = 0;
            for (let i = 0; i < targetLine; i++) {
                rowsAbove += dispRows(INDENT.length + PREFIX_LEN + lines[i]!.length);
            }
            const absInLine = INDENT.length + PREFIX_LEN + targetCol;
            const c = cols();
            const wrapRow = Math.floor(absInLine / c);
            const wrapCol = absInLine % c;
            const targetRowFromTop = rowsAbove + wrapRow;

            const currentRowFromTop = totalRows - 1;
            const up = currentRowFromTop - targetRowFromTop;
            if (up > 0) stdout.write(`\x1b[${up}A`);
            else if (up < 0) stdout.write(`\x1b[${-up}B`);
            stdout.write(`\r\x1b[${wrapCol + 1}G`);

            cursorRow = targetRowFromTop;
        };

        const submit = (): void => {
            render(true);
            cleanup();
            resolve(buffer);
        };
        const cancel = (): void => {
            render(true);
            cleanup();
            reject(new Error("Input cancelled."));
        };

        const insertText = (s: string): void => {
            if (!s) return;
            buffer = buffer.slice(0, cursorPos) + s + buffer.slice(cursorPos);
            cursorPos += s.length;
        };

        const normalizePasted = (s: string): string => s.replace(/\r\n|\r/g, "\n");

        const onData = (data: string): void => {
            let s = data;
            while (s.length > 0) {
                if (pasting) {
                    const end = s.indexOf("\x1b[201~");
                    if (end === -1) {
                        insertText(normalizePasted(s));
                        s = "";
                    } else {
                        insertText(normalizePasted(s.slice(0, end)));
                        pasting = false;
                        s = s.slice(end + 6);
                    }
                    continue;
                }

                if (s.startsWith("\x1b[200~")) {
                    pasting = true;
                    s = s.slice(6);
                    continue;
                }

                // Shift+Enter: modifyOtherKeys legacy form and CSI-u form.
                if (s.startsWith("\x1b[27;2;13~")) {
                    insertText("\n");
                    s = s.slice(10);
                    continue;
                }
                if (s.startsWith("\x1b[13;2u")) {
                    insertText("\n");
                    s = s.slice(7);
                    continue;
                }

                const ch = s[0]!;

                if (ch === "\r" || ch === "\n") {
                    submit();
                    return;
                }
                if (ch === "\x03") {
                    cancel();
                    return;
                }
                if (ch === "\x04") {
                    submit();
                    return;
                }
                if (ch === "\x7f" || ch === "\b") {
                    if (cursorPos > 0) {
                        buffer = buffer.slice(0, cursorPos - 1) + buffer.slice(cursorPos);
                        cursorPos--;
                    }
                    s = s.slice(1);
                    continue;
                }
                if (ch === "\x15") {
                    const lineStart = buffer.lastIndexOf("\n", cursorPos - 1) + 1;
                    buffer = buffer.slice(0, lineStart) + buffer.slice(cursorPos);
                    cursorPos = lineStart;
                    s = s.slice(1);
                    continue;
                }
                if (ch === "\x0b") {
                    const lineEnd = buffer.indexOf("\n", cursorPos);
                    const e = lineEnd === -1 ? buffer.length : lineEnd;
                    buffer = buffer.slice(0, cursorPos) + buffer.slice(e);
                    s = s.slice(1);
                    continue;
                }

                if (s.startsWith("\x1b[D")) {
                    if (cursorPos > 0) cursorPos--;
                    s = s.slice(3);
                    continue;
                }
                if (s.startsWith("\x1b[C")) {
                    if (cursorPos < buffer.length) cursorPos++;
                    s = s.slice(3);
                    continue;
                }
                if (s.startsWith("\x1b[A")) {
                    const curStart = buffer.lastIndexOf("\n", cursorPos - 1) + 1;
                    if (curStart === 0) {
                        cursorPos = 0;
                    } else {
                        const col = cursorPos - curStart;
                        const prevNl = curStart - 1;
                        const prevStart = buffer.lastIndexOf("\n", prevNl - 1) + 1;
                        const prevLen = prevNl - prevStart;
                        cursorPos = prevStart + Math.min(col, prevLen);
                    }
                    s = s.slice(3);
                    continue;
                }
                if (s.startsWith("\x1b[B")) {
                    const curStart = buffer.lastIndexOf("\n", cursorPos - 1) + 1;
                    const curEnd = buffer.indexOf("\n", cursorPos);
                    if (curEnd === -1) {
                        cursorPos = buffer.length;
                    } else {
                        const col = cursorPos - curStart;
                        const nextStart = curEnd + 1;
                        const nextEnd = buffer.indexOf("\n", nextStart);
                        const nextLen = (nextEnd === -1 ? buffer.length : nextEnd) - nextStart;
                        cursorPos = nextStart + Math.min(col, nextLen);
                    }
                    s = s.slice(3);
                    continue;
                }
                if (s.startsWith("\x1b[H") || s.startsWith("\x1b[1~") || s.startsWith("\x1b[7~")) {
                    cursorPos = buffer.lastIndexOf("\n", cursorPos - 1) + 1;
                    s = s.slice(s.startsWith("\x1b[H") ? 3 : 4);
                    continue;
                }
                if (s.startsWith("\x1b[F") || s.startsWith("\x1b[4~") || s.startsWith("\x1b[8~")) {
                    const eol = buffer.indexOf("\n", cursorPos);
                    cursorPos = eol === -1 ? buffer.length : eol;
                    s = s.slice(s.startsWith("\x1b[F") ? 3 : 4);
                    continue;
                }

                // Swallow any other CSI / SS3 escape sequence we don't handle.
                if (ch === "\x1b") {
                    let i = 1;
                    if (s[1] === "[") {
                        i = 2;
                        while (i < s.length && /[\x30-\x3f]/.test(s[i]!)) i++;
                        while (i < s.length && /[\x20-\x2f]/.test(s[i]!)) i++;
                        if (i < s.length && /[\x40-\x7e]/.test(s[i]!)) i++;
                    } else if (s[1] === "O" && s.length >= 3) {
                        i = 3;
                    } else {
                        i = 2;
                    }
                    s = s.slice(i);
                    continue;
                }

                // Run of plain printable chars (TAB allowed).
                let n = 0;
                while (n < s.length) {
                    const code = s.charCodeAt(n);
                    if (code < 0x20 && code !== 0x09) break;
                    if (code === 0x7f) break;
                    if (s[n] === "\x1b") break;
                    n++;
                }
                if (n > 0) {
                    insertText(s.slice(0, n));
                    s = s.slice(n);
                    continue;
                }

                s = s.slice(1);
            }
            render(false);
        };

        stdin.on("data", onData);
        render(false);
    });
}

// ---------------------------------------------------------------------------
// formatError — pretty-print an Error chain (Error.cause-aware)
// ---------------------------------------------------------------------------

export function formatError(e: unknown): string {
    if (!(e instanceof Error)) return String(e);
    const parts = [`${C.red("✗ " + e.name)}: ${e.message}`];
    let cause: unknown = (e as Error & { cause?: unknown }).cause;
    while (cause) {
        if (cause instanceof Error) {
            const code = (cause as Error & { code?: string }).code;
            parts.push(C.dim(`  cause: ${cause.name}: ${cause.message}${code ? ` (code=${code})` : ""}`));
            cause = (cause as Error & { cause?: unknown }).cause;
        } else {
            parts.push(C.dim(`  cause: ${String(cause)}`));
            break;
        }
    }
    return parts.join("\n");
}
