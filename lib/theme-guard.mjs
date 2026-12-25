// Without --theme-css, NormWind judges by Tailwind's default theme. That is
// wrong exactly where a project redefines it: with `--radius-lg: 10px`,
// `rounded-[8px]` is not `rounded-lg`. NormWind does not guess which stylesheet
// is the project's entry, but it can see which default values any of them
// change, and leave out the rewrites that rest on one of those.

import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { getProjectThemeCssHash, loadTailwindDesignSystem } from "./design-system.mjs";
import { listCssFiles } from "./discovery.mjs";
import { readImportPrefix, readThemeDeclarations } from "./theme-css.mjs";
import { parseToken } from "./tokens.mjs";

const MAX_THEME_CSS_FILES = 2_000;
const MAX_THEME_CSS_FILE_BYTES = 1024 * 1024;
const MAX_LISTED_NAMES = 4;
// Variants compile to a literal value (`@media (width >= 64rem)`), not to a
// var(), so a renamed breakpoint is matched by its theme namespace instead, for
// the variants that carry a size.
const SIZE_VARIANT = /@|\b(?:min|max)-\[/;
const VARIANT_NAMESPACES = /^--(?:breakpoint|container)-|^--\*$/;

let guardPromise = null;
let guard = null;
let notePrinted = false;

function relativeToCwd(filePath) {
    return path.relative(process.cwd(), filePath).replace(/\\/g, "/") || filePath;
}

async function readThemeSources() {
    const sources = [];
    for (const filePath of (await listCssFiles()).slice(0, MAX_THEME_CSS_FILES)) {
        const stats = await fs.stat(filePath).catch(() => null);
        if (!stats?.isFile() || stats.size > MAX_THEME_CSS_FILE_BYTES) {
            continue;
        }
        const css = await fs.readFile(filePath, "utf8").catch(() => "");
        const prefix = css.includes("prefix(") ? readImportPrefix(css) : null;
        if (prefix) {
            console.error(
                `normwinds: note: ${relativeToCwd(filePath)} sets the class prefix "${prefix}". Pass --theme-css ${relativeToCwd(filePath)} so prefixed classes are checked in full.`,
            );
        }
        if (css.includes("@theme")) {
            sources.push({ filePath, declarations: readThemeDeclarations(css) });
        }
    }
    return sources;
}

// The default theme values the project's stylesheets change: name -> file.
function findOverrides(sources, defaultValues) {
    const overrides = new Map();
    const normalize = (value) => value.replace(/\s+/g, " ").trim();
    for (const { filePath, declarations } of sources) {
        for (const [name, value] of declarations) {
            const changesDefault = name.includes("*")
                || (defaultValues.has(name) && normalize(defaultValues.get(name).value) !== normalize(value));
            if (changesDefault && !overrides.has(name)) {
                overrides.set(name, filePath);
            }
        }
    }
    return overrides;
}

async function buildGuard() {
    if (getProjectThemeCssHash()) {
        return null;
    }
    const sources = await readThemeSources();
    if (!sources.some(({ declarations }) => declarations.size > 0)) {
        return null;
    }
    const { designSystem } = await loadTailwindDesignSystem();
    const overrides = findOverrides(sources, designSystem.theme.values);
    if (overrides.size === 0) {
        return null;
    }
    const wildcards = [...overrides.keys()].filter((name) => name.includes("*")).map((name) => [name.slice(0, name.indexOf("*")), name]);
    return {
        designSystem,
        overrides,
        findOverride: (name) => (overrides.has(name) ? name : wildcards.find(([start]) => name.startsWith(start))?.[1]),
        variantOverride: [...overrides.keys()].find((name) => VARIANT_NAMESPACES.test(name)),
        verdicts: new Map(),
    };
}

// Look at the project's stylesheets once per run. Best effort: a failure leaves
// the guard off, which is how every run behaved before it existed.
export async function prepareThemeGuard() {
    guardPromise ??= buildGuard().catch(() => null);
    guard = await guardPromise;
}

function printNote(name) {
    if (notePrinted) {
        return;
    }
    notePrinted = true;
    const file = relativeToCwd(guard.overrides.get(name));
    const names = [...guard.overrides].filter(([, from]) => from === guard.overrides.get(name)).map(([key]) => key);
    const listed = names.slice(0, MAX_LISTED_NAMES).join(", ") + (names.length > MAX_LISTED_NAMES ? `, and ${names.length - MAX_LISTED_NAMES} more` : "");
    console.error(
        `normwinds: note: ${file} changes Tailwind's default theme (${listed}). Rewrites that depend on a changed value were left out; pass --theme-css ${file} to judge by your own theme.`,
    );
}

function readThemeVariables(className) {
    const css = guard.designSystem.candidatesToCss([className])?.[0] ?? "";
    return new Set([...css.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]));
}

function findRewriteOverride(candidate, canonical) {
    const { variants } = parseToken(candidate);
    if (guard.variantOverride && SIZE_VARIANT.test(variants) && variants !== parseToken(canonical).variants) {
        return guard.variantOverride;
    }
    // A value both forms read (`[&_a]:rounded-md` -> `...:rounded-md`) stays the
    // same whatever the project makes of it.
    const before = readThemeVariables(candidate);
    const after = readThemeVariables(canonical);
    for (const name of [...before, ...after]) {
        const override = before.has(name) && after.has(name) ? null : guard.findOverride(name);
        if (override) {
            return override;
        }
    }
    return null;
}

// Whether writing `candidate` as `canonical` rests on a default theme value the
// project changes. Always false until prepareThemeGuard has run.
export function dependsOnProjectTheme(candidate, canonical) {
    if (!guard || candidate === canonical) {
        return false;
    }
    if (!guard.verdicts.has(candidate)) {
        guard.verdicts.set(candidate, findRewriteOverride(candidate, canonical));
    }
    const override = guard.verdicts.get(candidate);
    if (override) {
        printNote(override);
    }
    return Boolean(override);
}
