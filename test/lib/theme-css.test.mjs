import test from "node:test";
import assert from "node:assert/strict";

import { extractDesignSystemCss, readImportPrefix, readThemeDeclarations } from "../../lib/theme-css.mjs";

const collapse = (css) => css.replace(/\s+/g, " ").trim();

test("only design-system rules survive, also from inside @layer and @media", () => {
    const { css, scripts } = extractDesignSystemCss(`
        /* @theme { --a: 1 } */
        @source "../x";
        @plugin "p" { opt: "}"; }
        @config './c.js';
        .a { color: red; &:hover { color: blue } }
        @media screen { @theme { --b: url("data:x;{"); } }
        @utility z { @apply unknown; }
        @custom-variant dark (&:is(.dark *));
    `);
    assert.strictEqual(
        collapse(css),
        `@theme { --b: url("data:x;{"); } @utility z { @apply unknown; } @custom-variant dark (&:is(.dark *));`,
    );
    assert.deepStrictEqual(scripts, [`@plugin "p"`, `@config './c.js'`]);
});

test("utilities that @apply can be left out", () => {
    const css = "@utility a { @apply x; } @utility b { color: red; }";
    assert.strictEqual(collapse(extractDesignSystemCss(css, { dropApplyingUtilities: true }).css), "@utility b { color: red; }");
});

test("theme declarations are read with nesting, wildcards and a missing last semicolon", () => {
    const declarations = readThemeDeclarations(`
        :root { --radius-lg: 1px; }
        @theme inline { --radius-*: initial; --radius-lg: calc(var(--r) - 2px); @keyframes k { to { --x: 1; } } --font-a: "x;y" }
    `);
    assert.deepStrictEqual([...declarations], [["--radius-*", "initial"], ["--radius-lg", "calc(var(--r) - 2px)"], ["--font-a", `"x;y"`]]);
});

test("the prefix comes from a Tailwind import only", () => {
    assert.strictEqual(readImportPrefix(`@import "tailwindcss" layer(x) prefix(tw);`), "tw");
    assert.strictEqual(readImportPrefix(`@import 'tailwindcss/theme.css' prefix(ui);`), "ui");
    assert.strictEqual(readImportPrefix(`@import "other" prefix(tw);`), null);
    assert.strictEqual(readImportPrefix(`/* @import "tailwindcss" prefix(tw); */`), null);
});
