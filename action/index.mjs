import * as core from "@actions/core";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { partitionFindingsByChangedLines, readChangedLines } from "../lib/changed-lines.mjs";
import { buildSarifReport } from "../lib/sarif.mjs";
import { certainMajor, readProjectTailwind } from "./tailwind-version.mjs";

const execFileAsync = promisify(execFile);
const ACTION_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(ACTION_ROOT, "dist", "normwind.mjs");
const BUNDLED_TAILWIND_CSS = path.join(ACTION_ROOT, "dist", "tailwindcss-index.css");
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const ACTION_TIMEOUT_MS = 10 * 60 * 1_000;

function parseBooleanInput(name, fallback) {
    const raw = core.getInput(name).trim();
    if (!raw) {
        return fallback;
    }
    if (/^(true|yes|on|1)$/i.test(raw)) {
        return true;
    }
    if (/^(false|no|off|0)$/i.test(raw)) {
        return false;
    }
    throw new Error(`Input "${name}" must be true or false, received "${raw}".`);
}

function parseIntegerInput(name, fallback, { min, max }) {
    const raw = core.getInput(name).trim();
    if (!raw) {
        return fallback;
    }
    if (!/^\d+$/.test(raw)) {
        throw new Error(`Input "${name}" must be an integer between ${min} and ${max}.`);
    }
    const value = Number.parseInt(raw, 10);
    if (value < min || value > max) {
        throw new Error(`Input "${name}" must be between ${min} and ${max}, received ${value}.`);
    }
    return value;
}

function isInside(parent, child) {
    const relative = path.relative(parent, child);
    return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function resolveWorkingDirectory() {
    const workspaceInput = process.env.GITHUB_WORKSPACE?.trim() || process.cwd();
    const workspace = await fs.realpath(workspaceInput).catch(() => {
        throw new Error(`GITHUB_WORKSPACE does not exist: ${workspaceInput}`);
    });
    const requested = core.getInput("working-directory").trim() || ".";
    const candidate = path.resolve(workspace, requested);
    const workingDirectory = await fs.realpath(candidate).catch(() => {
        throw new Error(`Working directory does not exist: ${candidate}`);
    });
    const stat = await fs.stat(workingDirectory);
    if (!stat.isDirectory()) {
        throw new Error(`Working directory is not a directory: ${workingDirectory}`);
    }
    if (!isInside(workspace, workingDirectory)) {
        throw new Error(`Working directory must stay inside GITHUB_WORKSPACE: ${requested}`);
    }
    return { workspace, workingDirectory };
}

function parseConfinedGlobs(name) {
    const values = core
        .getMultilineInput(name)
        .map((value) => value.trim())
        .filter(Boolean);
    for (const value of values) {
        const segments = value.replaceAll("\\", "/").split("/");
        if (
            value.includes("\0")
            || path.isAbsolute(value)
            || path.win32.isAbsolute(value)
            || segments.includes("..")
        ) {
            throw new Error(`Input "${name}" must stay inside the working directory: ${value}`);
        }
    }
    return values;
}

function parsePatterns() {
    return parseConfinedGlobs("patterns");
}

// An existing checkout file named by an input (theme-css, baseline): resolved
// through realpath so a symlink cannot point the scanner outside the workspace.
async function resolveCheckoutFile(value, label, { workspace, workingDirectory }) {
    if (!value) {
        return "";
    }
    const candidate = path.resolve(workingDirectory, value);
    const realPath = await fs.realpath(candidate).catch(() => {
        throw new Error(`${label} does not exist: ${candidate}`);
    });
    if (!isInside(workspace, realPath)) {
        throw new Error(`${label} must stay inside GITHUB_WORKSPACE: ${value}`);
    }
    const stat = await fs.stat(realPath);
    if (!stat.isFile()) {
        throw new Error(`${label} is not a regular file: ${realPath}`);
    }
    return realPath;
}

async function resolveThemeCss(themeCss, context) {
    return resolveCheckoutFile(themeCss, "Theme CSS entry", context);
}

// The SARIF target is written by the Action, not the scanner, so it is
// validated the same way every other checkout-relative path is: no absolute
// paths, no traversal, and the deepest existing parent directory is resolved
// through realpath so a symlink cannot escape the workspace.
export async function resolveSarifTarget(sarifFile, { workspace, workingDirectory }) {
    if (!sarifFile) {
        return "";
    }
    const segments = sarifFile.replaceAll("\\", "/").split("/");
    if (
        sarifFile.includes("\0")
        || path.isAbsolute(sarifFile)
        || path.win32.isAbsolute(sarifFile)
        || segments.includes("..")
    ) {
        throw new Error(`Input "sarif-file" must stay inside the working directory: ${sarifFile}`);
    }
    const realWorkspace = await fs.realpath(workspace).catch(() => path.resolve(workspace));
    const candidate = path.resolve(workingDirectory, sarifFile);
    const candidateStat = await fs.lstat(candidate).catch(() => null);
    if (candidateStat?.isSymbolicLink()) {
        throw new Error(`Input "sarif-file" must not be a symbolic link: ${sarifFile}`);
    }
    if (candidateStat?.isDirectory()) {
        throw new Error(`Input "sarif-file" is a directory: ${sarifFile}`);
    }

    let current = path.dirname(candidate);
    const missingParts = [];
    let realAncestor = null;
    while (true) {
        try {
            realAncestor = await fs.realpath(current);
            break;
        } catch (error) {
            if (error?.code !== "ENOENT") {
                throw error;
            }
            const parent = path.dirname(current);
            if (parent === current) {
                throw new Error(`Input "sarif-file" parent does not exist: ${sarifFile}`);
            }
            missingParts.unshift(path.basename(current));
            current = parent;
        }
    }

    if (!isInside(realWorkspace, realAncestor)) {
        throw new Error(`Input "sarif-file" must stay inside GITHUB_WORKSPACE: ${sarifFile}`);
    }
    const ancestorStat = await fs.stat(realAncestor);
    if (!ancestorStat.isDirectory()) {
        throw new Error(`Input "sarif-file" parent is not a directory: ${sarifFile}`);
    }

    const resolvedParent = missingParts.length > 0 ? path.join(realAncestor, ...missingParts) : realAncestor;
    return path.join(resolvedParent, path.basename(candidate));
}

// One SARIF builder for the CLI and the Action (lib/sarif.mjs). Code scanning
// resolves every uri from the REPOSITORY root, so the Action feeds it the
// normalised findings, whose paths are workspace-relative, never the CLI's,
// which are relative to working-directory.
const RULE_ID = "tailwindcss/enforces-shorthand";

function buildSarifFromFindings(payload, findings, complete) {
    return buildSarifReport(
        findings.map((finding) => ({
            filePath: finding.file,
            line: finding.line,
            column: finding.column,
            endLine: finding.endLine,
            message: finding.message,
        })),
        payload.lintedFiles,
        { version: payload.version, ruleId: typeof payload.ruleId === "string" ? payload.ruleId : RULE_ID, complete },
    );
}

// changed-lines-only needs a base to diff against. On a pull_request event
// GitHub names the target branch in GITHUB_BASE_REF; anywhere else the
// workflow must say which ref to use, because guessing would gate the wrong
// lines.
function resolveDiffBase() {
    const explicit = core.getInput("diff-base").trim();
    if (explicit) {
        return explicit;
    }
    const baseRef = process.env.GITHUB_BASE_REF?.trim();
    if (baseRef) {
        return `origin/${baseRef}`;
    }
    throw new Error('Input "changed-lines-only" needs "diff-base" outside a pull_request event.');
}

// Keeps only findings on changed lines, so annotations, the SARIF file, the
// outputs and the exit code gate new code alone. The runner's JSON report
// keeps every finding, so the older debt stays on record. The diff is read
// here rather than in the scanner, whose environment is scrubbed of PATH.
async function gateToChangedLines(payload, execution, { diffBase, workingDirectory }) {
    let lookup;
    try {
        // git starts in ACTION_ROOT, not the untrusted checkout, so a committed
        // git.exe there is never the one run.
        lookup = await readChangedLines(diffBase, { cwd: workingDirectory, gitCwd: ACTION_ROOT });
    } catch (error) {
        throw new Error(
            `changed-lines-only could not diff against "${diffBase}" (check out with fetch-depth: 0): ${error?.message || String(error)}`,
        );
    }
    const { changed, unchanged } = partitionFindingsByChangedLines(
        payload.findings,
        lookup,
        (finding) => path.resolve(workingDirectory, String(finding?.filePath ?? "")),
    );
    const exitCode = execution.exitCode === 1 && changed.length === 0 ? 0 : execution.exitCode;
    return {
        gatedPayload: { ...payload, findingCount: changed.length, findings: changed },
        gatedExecution: { ...execution, exitCode },
        unchangedCount: unchanged.length,
    };
}

function parseCliPayload(stdout) {
    const trimmed = String(stdout ?? "").trim();
    if (!trimmed) {
        throw new Error("NormWind returned no JSON report.");
    }
    let payload;
    try {
        payload = JSON.parse(trimmed);
    } catch {
        throw new Error("NormWind returned malformed JSON; the Action could not create annotations.");
    }
    if (
        !Number.isInteger(payload?.findingCount)
        || !Number.isInteger(payload?.lintedFiles)
        || !Array.isArray(payload?.findings)
        || typeof payload?.version !== "string"
    ) {
        throw new Error("NormWind returned an invalid report shape.");
    }
    return payload;
}

function normalizeFinding(finding, { workspace, workingDirectory }) {
    const originalPath = String(finding?.filePath ?? "");
    const absolutePath = path.resolve(workingDirectory, originalPath);
    const annotationPath = isInside(workspace, absolutePath)
        ? path.relative(workspace, absolutePath).replaceAll(path.sep, "/")
        : originalPath.replaceAll("\\", "/");
    const line = Number.isInteger(finding?.line) && finding.line > 0 ? finding.line : 1;
    const column = Number.isInteger(finding?.column) && finding.column > 0 ? finding.column : 1;
    return {
        file: annotationPath,
        line,
        column,
        ...(Number.isInteger(finding?.endLine) && finding.endLine > line ? { endLine: finding.endLine } : {}),
        message: String(finding?.message ?? "Tailwind class can be normalized."),
    };
}

export function escapeHtml(value) {
    return String(value)
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

export function scannerEnvironment(workspace, { tailwindVersion = "" } = {}) {
    const environment = {
        FORCE_COLOR: "0",
        NO_COLOR: "1",
        NORMWIND_ACTION_WORKSPACE: workspace,
        NORMWIND_BUNDLED_TAILWIND_CSS: BUNDLED_TAILWIND_CSS,
        NORMWIND_DISABLE_DISK_CACHE: "1",
        NORMWIND_FORCE_BUNDLED_RUNTIME: "1",
        // What the project installs: the scanner says so when that is older than
        // the engine it judges with.
        ...(tailwindVersion ? { NORMWIND_PROJECT_TAILWIND_VERSION: tailwindVersion } : {}),
    };
    const preservedKeys = new Set([
        "APPDATA",
        "COMSPEC",
        "LOCALAPPDATA",
        "SYSTEMROOT",
        "TEMP",
        "TMP",
        "TMPDIR",
        "WINDIR",
    ]);
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && preservedKeys.has(key.toUpperCase())) {
            environment[key] = value;
        }
    }
    return environment;
}

async function executeCli(args, workingDirectory, workspace, scannerOptions) {
    try {
        const result = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
            cwd: workingDirectory,
            env: scannerEnvironment(workspace, scannerOptions),
            maxBuffer: MAX_BUFFER_BYTES,
            timeout: ACTION_TIMEOUT_MS,
            windowsHide: true,
        });
        return { exitCode: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    } catch (error) {
        if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
            throw new Error(
                `NormWind's report exceeded the Action's ${MAX_BUFFER_BYTES / (1024 * 1024)} MB output limit. Narrow the scan with the patterns or ignore inputs.`,
            );
        }
        if (error?.killed || (error?.signal && typeof error?.code !== "number")) {
            throw new Error(
                `NormWind did not finish within the Action's ${ACTION_TIMEOUT_MS / 60_000}-minute limit and was stopped (${error.signal ?? "timeout"}). Narrow the scan with the patterns or ignore inputs.`,
            );
        }
        if (typeof error?.code === "number") {
            return {
                exitCode: error.code,
                stdout: error.stdout ?? "",
                stderr: error.stderr ?? "",
            };
        }
        throw error;
    }
}

// The scanner's notes (a target that matched nothing, a theme it was not told
// about) go to stderr, which used to be shown only when the run failed.
function relayScannerNotes(stderr) {
    for (const line of String(stderr ?? "").split(/\r?\n/).filter((text) => text.trim())) {
        if (/^normwinds: (?:warning|note):/.test(line)) {
            core.warning(line.replace(/^normwinds: (?:warning|note):\s*/, "NormWind: "));
        } else {
            core.info(line);
        }
    }
}

// A v3 project judged by v4 rules gets suggestions for classes it does not have.
async function resolveProjectTailwindVersion(context) {
    const tailwind = await readProjectTailwind({ ...context, isInside });
    const major = certainMajor(tailwind);
    if (major !== null && major < 4) {
        throw new Error(
            `This project uses tailwindcss ${tailwind.version ?? tailwind.range}; NormWind supports Tailwind CSS v4 only and will not audit a v${major} project.`,
        );
    }
    return tailwind?.version ?? "";
}

async function writeReport(payload) {
    const reportDirectory = process.env.RUNNER_TEMP?.trim() || os.tmpdir();
    await fs.mkdir(reportDirectory, { recursive: true });
    const reportPath = path.join(reportDirectory, `normwind-report-${process.pid}.json`);
    await fs.writeFile(reportPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    return reportPath;
}

async function writeSummary(payload, findings, exitCode, annotatedCount, unchangedCount = 0) {
    const result = exitCode === 0 ? "Clean" : exitCode === 1 ? "Findings" : "Incomplete";
    core.summary
        .addHeading("NormWind Tailwind audit", 2)
        .addTable([
            [
                { data: "Result", header: true },
                { data: "Files scanned", header: true },
                { data: "Findings", header: true },
                { data: "Version", header: true },
            ],
            [result, String(payload.lintedFiles), String(payload.findingCount), escapeHtml(payload.version)],
        ]);

    if (unchangedCount > 0) {
        core.summary.addRaw(
            `\n${unchangedCount} finding(s) on unchanged lines were not gated; they remain in the JSON report.\n`,
        );
    }

    // With a baseline, say how much legacy debt it is holding back, so a green
    // run is not mistaken for a clean codebase.
    const baseline = payload.baseline;
    if (baseline && typeof baseline === "object") {
        const suppressed = Number.isInteger(baseline.suppressed) ? baseline.suppressed : 0;
        const exceeded = Number.isInteger(baseline.exceeded) ? baseline.exceeded : 0;
        const stale = Number.isInteger(baseline.stale) ? baseline.stale : 0;
        core.summary.addRaw(
            `\nBaseline: ${suppressed} existing finding(s) held back, ${exceeded} file(s) over their count, ${stale} count(s) to lower.\n`,
        );
    }

    if (findings.length > 0) {
        const rows = findings.slice(0, 100).map((finding) => [
            `<code>${escapeHtml(finding.file)}</code>`,
            `${finding.line}:${finding.column}`,
            escapeHtml(finding.message),
        ]);
        core.summary.addHeading("Findings", 3).addTable([
            [
                { data: "File", header: true },
                { data: "Location", header: true },
                { data: "Suggested normalization", header: true },
            ],
            ...rows,
        ]);
        if (findings.length > rows.length) {
            core.summary.addRaw(`\n${findings.length - rows.length} additional finding(s) omitted from the summary.\n`);
        }
        if (findings.length > annotatedCount) {
            core.summary.addRaw(`\n${findings.length - annotatedCount} finding(s) were reported only in this summary.\n`);
        }
    }

    await core.summary.write();
}

function conciseError(stderr) {
    const text = String(stderr ?? "").trim();
    if (!text) {
        return "NormWind could not complete the audit.";
    }
    return text.length > 2_000 ? `${text.slice(0, 1_997)}...` : text;
}

function reportExecutionOutcome(execution, payload, failOnFindings) {
    if (execution.exitCode === 2) {
        core.setOutput("result", "error");
        core.setFailed(conciseError(execution.stderr));
        return true;
    }
    if (execution.exitCode !== 0 && execution.exitCode !== 1) {
        core.setOutput("result", "error");
        core.setFailed(`NormWind exited with unexpected code ${execution.exitCode}.`);
        return true;
    }
    if (execution.exitCode === 0 && payload.findingCount !== 0) {
        core.setOutput("result", "error");
        core.setFailed("NormWind reported findings but exited successfully; refusing an inconsistent result.");
        return true;
    }
    if (execution.exitCode === 1 && payload.findingCount === 0) {
        core.setOutput("result", "error");
        core.setFailed("NormWind exited for findings but returned an empty report; refusing an inconsistent result.");
        return true;
    }
    if (payload.findingCount > 0) {
        core.setOutput("result", "findings");
        const message = `NormWind found ${payload.findingCount} normalization issue(s) across ${payload.lintedFiles} scanned file(s).`;
        if (failOnFindings) {
            core.setFailed(message);
        } else {
            core.notice(message);
        }
        return true;
    }
    return false;
}

export async function runAction() {
    try {
        const { workspace, workingDirectory } = await resolveWorkingDirectory();
        const patterns = parsePatterns();
        const ignores = parseConfinedGlobs("ignore");
        const failOnFindings = parseBooleanInput("fail-on-findings", true);
        const suggestNamedThemeVars = parseBooleanInput("suggest-named-theme-vars", false);
        const maxAnnotations = parseIntegerInput("max-annotations", 10, { min: 0, max: 50 });
        const changedLinesOnly = parseBooleanInput("changed-lines-only", false);
        const allowEmpty = parseBooleanInput("allow-empty", false);
        const diffBase = changedLinesOnly ? resolveDiffBase() : "";
        const themeCss = await resolveThemeCss(core.getInput("theme-css").trim(), {
            workspace,
            workingDirectory,
        });
        const sarifFile = await resolveSarifTarget(core.getInput("sarif-file").trim(), {
            workspace,
            workingDirectory,
        });
        const baseline = await resolveCheckoutFile(core.getInput("baseline").trim(), "Baseline file", {
            workspace,
            workingDirectory,
        });

        if (suggestNamedThemeVars && !themeCss) {
            throw new Error('Input "suggest-named-theme-vars" requires "theme-css".');
        }

        const tailwindVersion = await resolveProjectTailwindVersion({ workspace, workingDirectory });

        const args = [...patterns, "--json"];
        if (themeCss) {
            args.push("--theme-css", themeCss);
        }
        if (suggestNamedThemeVars) {
            args.push("--suggest-named-theme-vars");
        }
        for (const ignore of ignores) {
            args.push("--ignore", ignore);
        }
        // Compare only: the Action never passes --update-baseline, because it
        // runs on untrusted PR input and must not write to the checkout.
        if (baseline) {
            args.push("--baseline", baseline);
        }
        if (allowEmpty) {
            args.push("--allow-empty");
        }

        core.info(`Running NormWind in ${workingDirectory}`);
        const execution = await executeCli(args, workingDirectory, workspace, { tailwindVersion });
        if (execution.exitCode !== 0 && !String(execution.stdout).trim()) {
            throw new Error(conciseError(execution.stderr));
        }
        relayScannerNotes(execution.stderr);
        const fullPayload = parseCliPayload(execution.stdout);
        const reportPath = await writeReport(fullPayload);
        let payload = fullPayload;
        let gatedExecution = execution;
        let unchangedCount = 0;
        if (changedLinesOnly) {
            ({ gatedPayload: payload, gatedExecution, unchangedCount } = await gateToChangedLines(
                fullPayload,
                execution,
                { diffBase, workingDirectory },
            ));
            core.info(`Gating on lines changed since ${diffBase}: ${unchangedCount} finding(s) on unchanged lines not gated.`);
        }
        const findings = payload.findings.map((finding) => normalizeFinding(finding, { workspace, workingDirectory }));

        core.setOutput("version", payload.version);
        core.setOutput("finding-count", payload.findingCount);
        core.setOutput("linted-files", payload.lintedFiles);
        core.setOutput("exit-code", gatedExecution.exitCode);
        core.setOutput("report-path", reportPath);

        if (sarifFile) {
            await fs.mkdir(path.dirname(sarifFile), { recursive: true });
            await fs.writeFile(sarifFile, `${JSON.stringify(buildSarifFromFindings(payload, findings, execution.exitCode !== 2), null, 2)}\n`, "utf8");
            core.setOutput("sarif-path", sarifFile);
        }

        const annotatedCount = Math.min(findings.length, maxAnnotations);
        for (const finding of findings.slice(0, annotatedCount)) {
            core.warning(finding.message, {
                file: finding.file,
                startLine: finding.line,
                startColumn: finding.column,
            });
        }

        await writeSummary(payload, findings, gatedExecution.exitCode, annotatedCount, unchangedCount);

        if (reportExecutionOutcome(gatedExecution, payload, failOnFindings)) {
            return;
        }

        core.setOutput("result", "clean");
        core.info(`NormWind found no issues across ${payload.lintedFiles} scanned file(s).`);
    } catch (error) {
        core.setOutput("result", "error");
        core.setOutput("exit-code", 2);
        core.setFailed(error instanceof Error ? error.message : String(error));
    }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
    await runAction();
}
