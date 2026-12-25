// Reading a project's Tailwind CSS for its theme, without building it.
//
// A real entry file holds far more than a theme: component rules that @apply
// utilities from packages, plugins, a JavaScript config. Tailwind refuses the
// whole file when one of those cannot be resolved, and running them is not an
// option (in the Action they are an untrusted pull request's code). Only the
// at-rules that decide what a class means are kept.

import { maskCssComments } from "./css.mjs";

// What defines a class, a variant or a theme value.
const DESIGN_SYSTEM_RULES = new Set(["@theme", "@utility", "@custom-variant"]);
// Rules that may wrap them.
const CONTAINER_RULES = new Set(["@layer", "@media", "@supports"]);
// JavaScript this never runs.
const SCRIPT_RULES = new Set(["@plugin", "@config"]);

// Split CSS into its top-level statements: { prelude, body } for a block (body
// without its braces), { prelude } for a `...;` statement.
function* cssStatements(css) {
    let start = 0;
    let bodyStart = -1;
    let depth = 0;
    let quote = null;
    let parens = 0;
    for (let i = 0; i < css.length; i += 1) {
        const ch = css[i];
        if (ch === "\\") {
            i += 1;
        } else if (quote) {
            quote = ch === quote ? null : quote;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (ch === "(") {
            parens += 1;
        } else if (ch === ")") {
            parens = Math.max(0, parens - 1);
        } else if (parens > 0) {
            continue;
        } else if (ch === "{") {
            if (depth === 0) {
                bodyStart = i + 1;
            }
            depth += 1;
        } else if (ch === "}") {
            depth = Math.max(0, depth - 1);
            if (depth === 0) {
                if (bodyStart !== -1) {
                    yield { prelude: css.slice(start, bodyStart - 1).trim(), body: css.slice(bodyStart, i) };
                }
                start = i + 1;
                bodyStart = -1;
            }
        } else if (ch === ";" && depth === 0) {
            yield { prelude: css.slice(start, i).trim() };
            start = i + 1;
        }
    }
}

function ruleName(prelude) {
    return /^@[\w-]+/.exec(prelude)?.[0].toLowerCase() ?? "";
}

// The design-system rules of a stylesheet, as CSS Tailwind can load on its own.
// `scripts` lists the @plugin/@config statements left out. With
// `dropApplyingUtilities`, an @utility that uses @apply is left out as well: its
// class is then unknown, which every safety check already treats as "do not touch".
export function extractDesignSystemCss(css, { dropApplyingUtilities = false } = {}) {
    const kept = [];
    const scripts = [];
    const visit = (source) => {
        for (const { prelude, body } of cssStatements(source)) {
            const name = ruleName(prelude);
            if (SCRIPT_RULES.has(name)) {
                scripts.push(prelude.replace(/\s+/g, " "));
            } else if (CONTAINER_RULES.has(name) && body !== undefined) {
                visit(body);
            } else if (DESIGN_SYSTEM_RULES.has(name)) {
                if (dropApplyingUtilities && name === "@utility" && /@apply\b/.test(body ?? "")) {
                    continue;
                }
                kept.push(body === undefined ? `${prelude};` : `${prelude} {${body}}`);
            }
        }
    };
    visit(maskCssComments(css));
    return { css: kept.join("\n"), scripts };
}

// Every custom property a stylesheet's @theme blocks declare: name -> value.
export function readThemeDeclarations(css) {
    const declarations = new Map();
    const visit = (source) => {
        for (const { prelude, body } of cssStatements(source)) {
            const name = ruleName(prelude);
            if (CONTAINER_RULES.has(name) && body !== undefined) {
                visit(body);
            } else if (name === "@theme" && body !== undefined) {
                // The last declaration may leave out its semicolon.
                for (const { prelude: statement, body: nested } of cssStatements(`${body};`)) {
                    const match = nested === undefined ? /^(--[\w*-]+)\s*:\s*([\s\S]*)$/.exec(statement) : null;
                    if (match) {
                        declarations.set(match[1], match[2].trim());
                    }
                }
            }
        }
    };
    visit(maskCssComments(css));
    return declarations;
}

// The class prefix set where Tailwind is imported
// (`@import "tailwindcss" prefix(tw);`), or null.
export function readImportPrefix(css) {
    return /@import\s+(["'])tailwindcss(?:\/[^"']*)?\1[^;]*\bprefix\(\s*([a-z]+)\s*\)/.exec(maskCssComments(css))?.[2] ?? null;
}
