// Which files a run scans.
//
// One engine everywhere: a bounded directory walker that applies NormWind's own
// ignore lists, .normwindignore and --ignore, plus the Action's hard caps on
// file count and total bytes. There used to be a second engine (ripgrep when it
// was on PATH) that also honoured .gitignore and read `[...]` as a character
// class, so the scanned set depended on the machine, and on Windows a bare
// `rg` resolved from the scanned folder first. .gitignore is deliberately not
// read: put generated sources in .normwindignore.

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { globPatternToRegExp } from "./glob.mjs";
import { FILE_SCAN_CONCURRENCY, runWithConcurrency } from "./concurrency.mjs";
import { MARKUP_EXTENSIONS } from "./scan-config.mjs";
import {
    ACTION_MAX_FILES,
    ACTION_MAX_TOTAL_SOURCE_BYTES,
    ACTION_WORKSPACE_ROOT,
    resolveActionSafePath,
} from "./workspace.mjs";

// Directory names that are never hand-authored source, at ANY depth.
const IGNORED_SEGMENTS = new Set([
    ".git",
    ".venv",
    ".next",
    ".nuxt",
    ".output",
    ".svelte-kit",
    ".astro",
    ".turbo",
    "cdk.out",
    "dist",
    "node_modules",
    "storybook-static",
    "test-results",
]);
// Names that are conventionally build output at the project root but are
// perfectly ordinary source directory names further down (`src/lib/build/`,
// `app/components/out/`), so they are only ignored at the root.
const IGNORED_ROOT_PREFIXES = [
    ".cache/",
    ".tmp/",
    "build/",
    "coverage/",
    "dist/",
    "out/",
    "test-results/",
    "vendor/",
];

function validateActionPattern(pattern) {
    if (!ACTION_WORKSPACE_ROOT) {
        return;
    }
    const normalized = pattern.replace(/\\/g, "/");
    const segments = normalized.split("/");
    if (
        pattern.includes("\0")
        || path.isAbsolute(pattern)
        || path.win32.isAbsolute(pattern)
        || segments.includes("..")
    ) {
        throw new Error(`normwinds: Action patterns must stay inside the working directory: ${pattern}`);
    }
}

function hasAllowedExtension(filePath) {
    return /\.(?:vue|svelte|astro|html|htm|js|mjs|cjs|ts|jsx|tsx|mts|cts)$/i.test(filePath);
}

function isMarkupFile(filePath) {
    return MARKUP_EXTENSIONS.has(path.extname(String(filePath ?? "")).toLowerCase());
}

function normalizeRelativePath(filePath) {
    return path.relative(process.cwd(), path.resolve(process.cwd(), filePath)).replace(/\\/g, "/");
}

const IGNORE_FILE_NAME = ".normwindignore";

// Extra ignore globs from --ignore and .normwindignore, compiled once.
let extraIgnoreMatchers = [];

// The .gitignore convention, for names and globs alike: a leading `/` or a slash
// in the middle anchors the pattern at the scan root, otherwise it matches at
// ANY depth; a trailing `/` is allowed; and a match on a folder covers
// everything under it.
function toIgnoreMatcher(pattern) {
    const cleaned = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (cleaned.startsWith("!")) {
        console.error(
            `normwinds: ignore pattern "${pattern.trim()}" has no effect: "!" (un-ignoring a path) is not supported.`,
        );
        return null;
    }
    const name = cleaned.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!name) {
        return null;
    }
    const base = cleaned.startsWith("/") || name.includes("/") ? name : `**/${name}`;
    const contents = globPatternToRegExp(`${base}/**`, { anchored: true });
    // `src/*/` names folders only, so a file `src/a.html` is not a match.
    return {
        regexes: /\/$/.test(cleaned) ? [contents] : [globPatternToRegExp(base, { anchored: true }), contents],
    };
}

async function loadIgnoreConfig(cliPatterns) {
    const patterns = [...cliPatterns];

    // The ignore FILE is checkout-controlled, so it is deliberately not read in
    // Action mode: a pull request could otherwise silence the audit on exactly
    // the files it changed. Explicit --ignore flags come from the workflow
    // author and are always honored.
    if (!ACTION_WORKSPACE_ROOT) {
        try {
            const raw = await fs.readFile(path.resolve(process.cwd(), IGNORE_FILE_NAME), "utf8");
            for (const line of raw.split(/\r?\n/)) {
                const value = line.trim();
                if (value && !value.startsWith("#")) {
                    patterns.push(value);
                }
            }
        } catch {
            // No ignore file is the normal case.
        }
    }

    extraIgnoreMatchers = patterns.map(toIgnoreMatcher).filter(Boolean);
}

function isIgnoredRelativePath(relativePath) {
    const normalized = relativePath.replace(/\\/g, "/");
    if (!normalized || normalized.startsWith("../")) {
        return true;
    }

    if (IGNORED_ROOT_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
        return true;
    }

    const segments = normalized.split("/");
    if (segments.some((segment) => IGNORED_SEGMENTS.has(segment))) {
        return true;
    }

    for (const matcher of extraIgnoreMatchers) {
        if (matcher.regexes.some((regex) => regex.test(normalized))) {
            return true;
        }
    }

    return false;
}

// Walk a directory tree and collect every file `accept` takes.
//
// Linked directories wait until every real one has been walked. A folder that
// can be reached both ways is then always reported by its own path, which is the
// path git, --baseline and --diff-base know it by.
//
// visitedRealPaths guards against symlink loops: a directory symlink cycle
// (A/link -> B, B/link -> A) would otherwise recurse forever. Each directory is
// realpath'd and deduped before it is read, so a loop is walked at most once.
async function walkDirectory(rootDirectory, results, { accept = hasAllowedExtension, refuseLinks = Boolean(ACTION_WORKSPACE_ROOT) } = {}) {
    const visitedRealPaths = new Set([await fs.realpath(rootDirectory).catch(() => rootDirectory)]);
    const linkedDirectories = [];

    const enter = async (directoryPath) => {
        const realPath = await fs.realpath(directoryPath).catch(() => null);
        if (!realPath || visitedRealPaths.has(realPath)) {
            return;
        }
        visitedRealPaths.add(realPath);
        await walk(directoryPath);
    };

    const walk = async (directoryPath) => {
        if (ACTION_WORKSPACE_ROOT) {
            await resolveActionSafePath(directoryPath, "scan directory");
        }
        let entries;
        try {
            entries = await fs.readdir(directoryPath, { withFileTypes: true });
        } catch {
            return;
        }

        for (const entry of entries) {
            const fullPath = path.join(directoryPath, entry.name);
            const relativePath = normalizeRelativePath(fullPath);
            if (isIgnoredRelativePath(relativePath)) {
                continue;
            }

            if (entry.isSymbolicLink()) {
                const targetStats = await fs.stat(fullPath).catch(() => null);
                if (!targetStats?.isDirectory()) {
                    continue;
                }
                if (refuseLinks) {
                    throw new Error(`normwinds: Action mode refuses directory symlinks: ${relativePath}`);
                }
                linkedDirectories.push(fullPath);
            } else if (entry.isDirectory()) {
                await enter(fullPath);
            } else if (entry.isFile() && accept(relativePath)) {
                results.push(path.resolve(fullPath));
            }
        }
    };

    await walk(rootDirectory);
    // In Action mode a link that is not refused is skipped: this walk is then a
    // side look (listCssFiles), and must not read past the workspace.
    while (!ACTION_WORKSPACE_ROOT && linkedDirectories.length > 0) {
        await enter(linkedDirectories.shift());
    }
}

// Every stylesheet under the working directory that is not ignored.
async function listCssFiles() {
    const files = [];
    await walkDirectory(process.cwd(), files, {
        accept: (relativePath) => /\.css$/i.test(relativePath),
        refuseLinks: false,
    });
    return files.sort((a, b) => a.localeCompare(b));
}

// Classifies one CLI target pattern into exactly one bucket: an explicit
// lintable file, a directory to walk, a glob to resolve later, or a refused
// file (one that exists but the ignore lists or the extension filter reject).
// Mutates the passed-in collections so the caller's loop stays flat.
//
// A path that exists on disk is taken literally BEFORE any glob test, so a
// Next/Nuxt/SvelteKit/Astro dynamic route such as `app/[slug]/page.tsx` is the
// file it names, not a pattern that never matches it.
async function classifyTargetPattern(pattern, { explicitFiles, directoryTargets, globPatterns, refusedFiles }) {
    validateActionPattern(pattern);

    const resolved = path.resolve(process.cwd(), pattern);
    let stats = null;
    let targetPath = resolved;
    let linkStats;
    try {
        linkStats = await fs.lstat(resolved);
    } catch {
        // Not a path on disk: a glob, or a typo that will match nothing and
        // be reported as such. Backslashes are path separators on input.
        globPatterns.push(pattern.replace(/\\/g, "/"));
        return;
    }
    if (ACTION_WORKSPACE_ROOT && linkStats.isSymbolicLink()) {
        targetPath = await resolveActionSafePath(resolved, `target "${pattern}"`);
        stats = await fs.stat(targetPath);
        if (stats.isDirectory()) {
            throw new Error(`normwinds: Action mode refuses directory symlink target: ${pattern}`);
        }
    } else {
        stats = await fs.stat(resolved);
    }

    if (stats.isDirectory()) {
        directoryTargets.push({ pattern, directoryPath: targetPath });
        return;
    }

    if (stats.isFile()) {
        const relativePath = normalizeRelativePath(targetPath);
        if (!isIgnoredRelativePath(relativePath) && hasAllowedExtension(relativePath)) {
            explicitFiles.add(path.resolve(targetPath));
        } else {
            refusedFiles.push(pattern);
        }
    }
}

// Walk the tree once (the walker already applies the ignore lists and the
// extension filter) and keep every file a glob matches.
async function resolveGlobPatternTargets(globPatterns, discoveredFiles, unmatchedTargets) {
    const globs = globPatterns.map((pattern) => ({ pattern, regex: globPatternToRegExp(pattern), matched: false }));
    const walkedFiles = [];
    await walkDirectory(process.cwd(), walkedFiles);
    for (const filePath of walkedFiles) {
        const relativePath = normalizeRelativePath(filePath);
        for (const glob of globs) {
            if (glob.regex.test(relativePath)) {
                glob.matched = true;
                discoveredFiles.add(path.resolve(filePath));
            }
        }
    }
    unmatchedTargets.push(...globs.filter((glob) => !glob.matched).map((glob) => glob.pattern));
}

// Positional targets are a union. A directory must still contribute all of
// its lintable files when a separate glob is supplied in the same command.
async function addDirectoryTargetFiles(directoryTargets, discoveredFiles, unmatchedTargets) {
    for (const { pattern, directoryPath } of directoryTargets) {
        const files = [];
        await walkDirectory(directoryPath, files);
        if (files.length === 0) {
            unmatchedTargets.push(pattern);
        }
        for (const filePath of files) {
            discoveredFiles.add(path.resolve(filePath));
        }
    }
}

// With no positional targets the whole scan root is walked. With targets,
// only what they name is scanned: a file argument that is ignored or has an
// unsupported extension contributes nothing and comes back in `refusedFiles`,
// so `normwind --fix dist/app.vue` can never widen into a whole-project
// rewrite. A directory or glob that names nothing comes back in
// `unmatchedTargets`. Returns { files, refusedFiles, unmatchedTargets }.
async function listTargetFiles(patterns) {
    const explicitFiles = new Set();
    const directoryTargets = [];
    const globPatterns = [];
    const refusedFiles = [];
    const unmatchedTargets = [];

    if (patterns.length === 0) {
        directoryTargets.push({ pattern: ".", directoryPath: process.cwd() });
    }
    for (const pattern of patterns) {
        await classifyTargetPattern(pattern, { explicitFiles, directoryTargets, globPatterns, refusedFiles });
    }

    const discoveredFiles = new Set(explicitFiles);

    if (globPatterns.length > 0) {
        await resolveGlobPatternTargets(globPatterns, discoveredFiles, unmatchedTargets);
    }

    if (directoryTargets.length > 0) {
        await addDirectoryTargetFiles(directoryTargets, discoveredFiles, unmatchedTargets);
    }

    const sortedFiles = [...discoveredFiles].sort((a, b) => a.localeCompare(b));
    if (!ACTION_WORKSPACE_ROOT) {
        return { files: sortedFiles, refusedFiles, unmatchedTargets };
    }
    if (sortedFiles.length > ACTION_MAX_FILES) {
        throw new Error(`normwinds: Action scan exceeds the ${ACTION_MAX_FILES}-file limit`);
    }
    const validated = await runWithConcurrency(sortedFiles, FILE_SCAN_CONCURRENCY, async (filePath) => {
        const realPath = await resolveActionSafePath(filePath, "scan target");
        const stats = await fs.stat(realPath);
        if (!stats.isFile()) {
            throw new Error(`normwinds: Action scan target is not a regular file: ${realPath}`);
        }
        return { filePath: realPath, size: stats.size };
    });
    const totalBytes = validated.reduce((sum, entry) => sum + entry.size, 0);
    if (totalBytes > ACTION_MAX_TOTAL_SOURCE_BYTES) {
        throw new Error(`normwinds: Action scan exceeds the ${ACTION_MAX_TOTAL_SOURCE_BYTES}-byte source limit`);
    }
    return {
        files: [...new Set(validated.map((entry) => entry.filePath))].sort((a, b) => a.localeCompare(b)),
        refusedFiles,
        unmatchedTargets,
    };
}

export { isMarkupFile, listCssFiles, listTargetFiles, loadIgnoreConfig };
