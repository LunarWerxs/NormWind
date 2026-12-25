// Resolving and loading the Tailwind engine that judges this run.
//
// Canonicalization has to follow the SCANNED project's Tailwind semantics
// rather than NormWind's bundled fallback, so runtime resolution,
// design-system loading, and the theme-CSS inlining that augments it are one
// concern behind one set of promises.

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import * as bundledTailwind from "tailwindcss";
import bundledTailwindPackage from "tailwindcss/package.json" with { type: "json" };
import { maskCssComments } from "./css.mjs";
import { extractDesignSystemCss, readImportPrefix } from "./theme-css.mjs";
import { setClassPrefix, setTailwindVersion } from "./tokens.mjs";
import {
    ACTION_MAX_THEME_BYTES,
    ACTION_MAX_THEME_FILES,
    ACTION_WORKSPACE_ROOT,
    bundledRequire,
    resolveActionSafePath,
} from "./workspace.mjs";

let tailwindModuleCache = null;

function resolveTailwindRuntime() {
    // Canonicalization must follow the target project's Tailwind semantics.
    // NormWind bundles Tailwind as a zero-config fallback, but using that newer
    // engine against a project pinned to an older v4 release can suggest a
    // named utility whose theme value or availability changed between minors.
    // Resolve from cwd first so local installs, npx runs, and monorepo package
    // directories all use the Tailwind version that will actually build the
    // scanned source.
    if (process.env.NORMWIND_FORCE_BUNDLED_RUNTIME !== "1") {
        let projectRequire = null;
        let projectPkg = null;
        try {
            projectRequire = createRequire(path.resolve(process.cwd(), "package.json"));
            projectPkg = projectRequire("tailwindcss/package.json");
        } catch {
            // A project-local Tailwind install is optional. The bundled engine
            // preserves standalone/global operation and existing zero-config use.
        }
        if (projectPkg) {
            const major = Number.parseInt(String(projectPkg.version ?? "").split(".")[0], 10);
            if (major !== 4) {
                // Every rule NormWind applies is a v4 rule (`mt-0!` important
                // syntax, v4 scale names, `wrap-break-word`). Judging a v3
                // project by them would report, and --fix would write, classes
                // that v3 does not have or that mean a different size.
                throw new Error(
                    `normwinds: this project uses tailwindcss ${projectPkg.version}; NormWind supports Tailwind CSS v4 only and will not audit or rewrite a v${Number.isNaN(major) ? "?" : major} project.`,
                );
            }
            return {
                tailwind: projectRequire("tailwindcss"),
                tailwindPkg: projectPkg,
                tailwindRequire: projectRequire,
                source: "project",
            };
        }
    }

    return {
        tailwind: bundledTailwind,
        tailwindPkg: bundledTailwindPackage,
        tailwindRequire: bundledRequire,
        tailwindIndexCssPath: process.env.NORMWIND_BUNDLED_TAILWIND_CSS || null,
        source: "bundled",
    };
}

function loadTailwind() {
    if (!tailwindModuleCache) {
        tailwindModuleCache = resolveTailwindRuntime();
        // The Action judges with the bundled engine but passes along the version
        // the project installs, which decides the class names it can use.
        const projectVersion = process.env.NORMWIND_PROJECT_TAILWIND_VERSION;
        setTailwindVersion(projectVersion || tailwindModuleCache.tailwindPkg.version);
        if (projectVersion) {
            warnOlderProjectTailwind(projectVersion, tailwindModuleCache.tailwindPkg.version);
        }
    }
    return tailwindModuleCache;
}

// A newer engine can name a class the project's Tailwind does not have yet.
function warnOlderProjectTailwind(projectVersion, engineVersion) {
    const [major, minor] = projectVersion.split(".").map(Number);
    const [engineMajor, engineMinor] = engineVersion.split(".").map(Number);
    if (major === engineMajor && minor < engineMinor) {
        console.error(
            `normwinds: note: this project uses Tailwind ${projectVersion}, but the audit ran with ${engineVersion}. A suggested class may need the newer version; the CLI judges by the installed one.`,
        );
    }
}

// Whether this run is judged by exactly the engine and theme NormWind ships
// and tests against. Shortcuts proven only for that pair check this first.
function usesBundledDefaults() {
    return projectThemeCssHash === null && loadTailwind().tailwindPkg.version === bundledTailwindPackage.version;
}

async function buildBaseDesignSystem() {
    const { tailwind, tailwindRequire, tailwindIndexCssPath: configuredCssPath } = loadTailwind();
    const tailwindIndexCssPath = configuredCssPath || tailwindRequire.resolve("tailwindcss/index.css");
    const css = await fs.readFile(tailwindIndexCssPath, "utf8");
    const designSystem = await tailwind.__unstable__loadDesignSystem(css, {
        from: tailwindIndexCssPath,
    });
    return { designSystem, tailwindIndexCssPath };
}

// The project theme that judges this run, set once from --theme-css before any
// cache is read. Without it every rewrite assumes Tailwind's DEFAULT theme: a
// project whose CSS redefines `--radius-lg` would get `rounded-[8px]` rewritten
// to `rounded-lg` and silently render a different radius.
let projectThemeCssPath = null;
let projectThemeCssHash = null;

async function useProjectThemeCss(themeCssPath) {
    const { designSystem, themeCssHash } = await loadAugmentedDesignSystem(themeCssPath);
    projectThemeCssPath = themeCssPath;
    projectThemeCssHash = themeCssHash;
    setClassPrefix(designSystem.theme?.prefix);
}

function getProjectThemeCssHash() {
    return projectThemeCssHash;
}

// The engine that canonicalizes, collapses and proves merges safe for this
// run: the project's theme when --theme-css was given, else the default one.
let designSystemPromise = null;
async function loadTailwindDesignSystem() {
    if (projectThemeCssPath) {
        return loadAugmentedDesignSystem(projectThemeCssPath);
    }
    if (!designSystemPromise) {
        designSystemPromise = buildBaseDesignSystem();
    }
    return designSystemPromise;
}

// A fresh, uncached engine of the same kind. Tailwind retains about 0.4 MB of
// heap per unique candidate an engine has canonicalized, so a caller working
// through thousands of them drops the engine and takes a new one per batch.
async function createTailwindDesignSystem() {
    return projectThemeCssPath
        ? buildAugmentedDesignSystem(projectThemeCssPath)
        : buildBaseDesignSystem();
}

// Match `@import "...";` (with or without trailing layer/media clauses), and
// `@reference "...";`, which names a stylesheet for its theme alone. Captures the
// specifier in group 2. Quotes can be " or '.
const CSS_IMPORT_REGEX = /@(?:import|reference)\s+(["'])([^"']+)\1[^;]*;\s*/g;

// True when an @import target is a local file path (`./x`, `../x`, `/x`).
// Anything else (`tailwindcss`, `tailwindcss/preflight`, `@scope/pkg`, URLs)
// is treated as a package/runtime import and dropped. Tailwind's own CSS is
// already prepended by the caller, and other package imports cannot be
// resolved without a real bundler.
function isLocalCssImportSpecifier(spec) {
    return spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/");
}

// Tailwind's own entry is prepended anyway, so dropping it is expected and
// silent. Anything else that is dropped is reported once.
const warnedDroppedImports = new Set();
function warnDroppedCssImport(spec, sourcePath) {
    if (spec === "tailwindcss" || spec.startsWith("tailwindcss/")) {
        return;
    }
    const key = `${sourcePath}\0${spec}`;
    if (warnedDroppedImports.has(key)) {
        return;
    }
    warnedDroppedImports.add(key);
    console.error(
        `normwinds: --theme-css: not following @import "${spec}" in ${sourcePath} (only ./, ../ and / paths are inlined; write "./${spec}" if it is a local file). Theme variables defined there are not seen.`,
    );
}

async function readThemeCssSource(filePath, budget) {
    const stats = await fs.stat(filePath);
    if (!stats.isFile()) {
        throw new Error(`normwinds: theme CSS path is not a regular file: ${filePath}`);
    }
    if (ACTION_WORKSPACE_ROOT) {
        budget.files += 1;
        budget.bytes += stats.size;
        if (budget.files > ACTION_MAX_THEME_FILES) {
            throw new Error(`normwinds: theme CSS import graph exceeds the Action limit of ${ACTION_MAX_THEME_FILES} files`);
        }
        if (budget.bytes > ACTION_MAX_THEME_BYTES) {
            throw new Error(`normwinds: theme CSS import graph exceeds the Action limit of ${ACTION_MAX_THEME_BYTES} bytes`);
        }
    }
    return fs.readFile(filePath, "utf8");
}


async function inlineLocalCssImports(sourceCss, sourcePath, visited, budget) {
    const sourceDir = path.dirname(sourcePath);
    const parts = [];
    let lastIndex = 0;
    // A commented-out `@import "./old-theme.css";` is not an import. Match
    // against a comment-masked copy (same length, so every index still lines
    // up) and slice the real text.
    const scannable = maskCssComments(sourceCss);
    // A fresh RegExp per recursion frame is required. Sharing the module-level
    // global instance lets a nested import reset its parent's lastIndex, which
    // can duplicate the CSS between imports and change last-declaration-wins
    // @theme semantics.
    const importRegex = new RegExp(CSS_IMPORT_REGEX.source, CSS_IMPORT_REGEX.flags);

    // `@import url(...)` is never inlined; report it rather than lose its
    // theme variables without a word.
    for (const urlImport of scannable.matchAll(/@import\s+url\(\s*(["']?)([^"')]+)\1\s*\)/g)) {
        warnDroppedCssImport(`url(${urlImport[2]})`, sourcePath);
    }

    let match;
    while ((match = importRegex.exec(scannable)) !== null) {
        parts.push(sourceCss.slice(lastIndex, match.index));
        lastIndex = importRegex.lastIndex;

        const spec = match[2];
        if (!isLocalCssImportSpecifier(spec)) {
            // Drop package/url imports. A bare relative name (`theme.css`
            // instead of `./theme.css`) lands here too, and any theme variables
            // it defines would silently go missing, so say so once per import.
            warnDroppedCssImport(spec, sourcePath);
            continue;
        }

        const importedCandidate = path.resolve(sourceDir, spec);
        let importedAbs;
        try {
            importedAbs = ACTION_WORKSPACE_ROOT
                ? await resolveActionSafePath(importedCandidate, `CSS import "${spec}"`)
                : importedCandidate;
        } catch (error) {
            throw new Error(
                `normwinds: failed to resolve CSS import "${spec}" from ${sourcePath}: ${error.message}`,
            );
        }
        if (visited.has(importedAbs)) {
            // Already inlined upstream, so skip it to avoid cycles and
            // duplicate @theme blocks.
            continue;
        }
        visited.add(importedAbs);

        let importedSource;
        try {
            importedSource = await readThemeCssSource(importedAbs, budget);
        } catch (error) {
            throw new Error(
                `normwinds: failed to read CSS import "${spec}" from ${sourcePath}: ${error.message}`,
            );
        }

        budget.prefix ??= readImportPrefix(importedSource);
        const inlined = await inlineLocalCssImports(importedSource, importedAbs, visited, budget);
        parts.push(`/* normwinds inlined: ${importedAbs} */\n${inlined}\n`);
    }

    parts.push(sourceCss.slice(lastIndex));
    return parts.join("");
}

async function resolveThemeCssEntry(themeCssPath) {
    const candidate = path.resolve(process.cwd(), themeCssPath);
    const absPath = ACTION_WORKSPACE_ROOT
        ? await resolveActionSafePath(candidate, "theme CSS entry")
        : candidate;
    const budget = { files: 0, bytes: 0 };
    const entrySource = await readThemeCssSource(absPath, budget);
    const visited = new Set([absPath]);
    budget.prefix = readImportPrefix(entrySource);
    const resolvedCss = await inlineLocalCssImports(entrySource, absPath, visited, budget);
    return { absPath, resolvedCss, prefix: budget.prefix, importedFiles: [...visited] };
}

// Separate cache for the user-augmented design system used by
// --suggest-named-theme-vars. Keyed by the absolute themeCssPath so multiple
// projects in the same Node process never cross-contaminate.
const augmentedDesignSystemPromises = new Map();

const warnedScripts = new Set();
function warnSkippedScripts(scripts, sourcePath) {
    for (const script of scripts) {
        const key = `${sourcePath}\0${script}`;
        if (warnedScripts.has(key)) {
            continue;
        }
        warnedScripts.add(key);
        console.error(
            `normwinds: --theme-css: not running ${script} from ${sourcePath}. Classes and theme values it adds are unknown here, and class lists that depend on them are left alone.`,
        );
    }
}

// Load Tailwind with the project's design-system rules on top of the default
// theme. An @utility may @apply a class only a package or plugin defines, which
// fails the whole load; those utilities are then left out and stay unknown.
async function loadProjectDesignSystem(baseCss, resolvedCss, prefix, { sourcePath, from }) {
    const { tailwind } = loadTailwind();
    // The dropped `@import "tailwindcss" prefix(tw)` is what set the prefix.
    const prefixCss = prefix ? `@theme prefix(${prefix}) {}\n` : "";
    const load = ({ css }) => tailwind.__unstable__loadDesignSystem(
        `${baseCss}\n/* normwinds: --theme-css */\n${prefixCss}${css}`,
        { from },
    );
    const extracted = extractDesignSystemCss(resolvedCss);
    warnSkippedScripts(extracted.scripts, sourcePath);
    try {
        return await load(extracted);
    } catch (error) {
        if (!/cannot apply/i.test(error?.message ?? "")) {
            throw error;
        }
        return load(extractDesignSystemCss(resolvedCss, { dropApplyingUtilities: true }));
    }
}

async function buildAugmentedDesignSystem(themeCssPath) {
    const absPath = path.resolve(process.cwd(), themeCssPath);
    const { tailwindRequire, tailwindIndexCssPath: configuredCssPath } = loadTailwind();
    const tailwindIndexCssPath = configuredCssPath || tailwindRequire.resolve("tailwindcss/index.css");
    const baseCss = await fs.readFile(tailwindIndexCssPath, "utf8");
    const { resolvedCss, prefix, importedFiles } = await resolveThemeCssEntry(themeCssPath);

    // Fail loud when the resolved CSS contains no @theme block and sets no class
    // prefix, the other thing an entry file can say about every class. Without
    // a project @theme there are no forwarders to detect, so silently
    // returning zero suggestions would mask a misconfiguration. Strip
    // CSS comments first so a comment that mentions "@theme" doesn't
    // satisfy the check.
    const cssWithoutComments = resolvedCss.replace(/\/\*[\s\S]*?\*\//g, "");
    if (!prefix && !/@theme\b/.test(cssWithoutComments)) {
        throw new Error(
            `normwinds: --theme-css resolved no @theme block. Inspected ${importedFiles.length} file(s) starting at ${absPath}. Either local @import directives could not be resolved, or the wrong CSS entry was provided.`,
        );
    }

    const themeCssHash = createHash("sha1").update(`${prefix ?? ""}\n${resolvedCss}`).digest("hex").slice(0, 12);
    const designSystem = await loadProjectDesignSystem(baseCss, resolvedCss, prefix, {
        sourcePath: absPath,
        from: tailwindIndexCssPath,
    });
    return { designSystem, tailwindIndexCssPath, themeCssHash, importedFiles };
}

async function loadAugmentedDesignSystem(themeCssPath) {
    const absPath = path.resolve(process.cwd(), themeCssPath);
    let promise = augmentedDesignSystemPromises.get(absPath);
    if (!promise) {
        promise = buildAugmentedDesignSystem(themeCssPath);
        augmentedDesignSystemPromises.set(absPath, promise);
    }
    return promise;
}

export {
    createTailwindDesignSystem,
    getProjectThemeCssHash,
    loadAugmentedDesignSystem,
    loadTailwind,
    loadTailwindDesignSystem,
    useProjectThemeCss,
    usesBundledDefaults,
};
