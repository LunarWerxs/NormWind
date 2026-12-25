// The project's own theme, class prefix and Tailwind version decide which
// rewrites are right.
import test from "node:test";
import assert from "node:assert/strict";

import { makeProject } from "./workspace.mjs";

const MARKUP = `<div class="w-[16px] rounded-[8px] rounded-[10px]"></div>`;
const wOnly = ["a.html: The class 'w-[16px]' can be written as 'w-4'"];
const wAndRadius = [...wOnly, "a.html: The class 'rounded-[10px]' can be written as 'rounded-lg'"];

test("without --theme-css, rewrites resting on a redefined theme value are left out and named", async (t) => {
    const project = await makeProject(t, {
        "a.html": MARKUP,
        "src/app.css": `@import "tailwindcss";\n@theme { --radius-lg: 10px; --color-brand: red }`,
    });
    const audit = await project.audit();
    assert.deepStrictEqual(audit.findings, wOnly);
    assert.match(audit.stderr, /note: src\/app\.css changes Tailwind's default theme \(--radius-lg\)/);
    assert.match(audit.stderr, /--theme-css src\/app\.css/);

    await project.run("--fix");
    assert.strictEqual(await project.read("a.html"), MARKUP.replace("w-[16px]", "w-4"));
});

test("a reset namespace counts as redefined, a new or unchanged value does not", async (t) => {
    const reset = await makeProject(t, { "a.html": MARKUP, "app.css": "@theme { --radius-*: initial; }" });
    assert.deepStrictEqual((await reset.audit()).findings, wOnly);

    const added = await makeProject(t, { "a.html": MARKUP, "app.css": "@theme { --radius-huge: 9rem; --radius-lg: 0.5rem; }" });
    const audit = await added.audit();
    assert.deepStrictEqual(audit.findings, [...wOnly, "a.html: The class 'rounded-[8px]' can be written as 'rounded-lg'"]);
    assert.strictEqual(audit.stderr, "");
});

test("a rewrite that keeps the same theme value is made whatever the project sets it to", async (t) => {
    const project = await makeProject(t, {
        "a.html": `<i class="[&:has([data-on])]:rounded-md"></i>`,
        "app.css": "@theme { --radius-md: 3px; --breakpoint-lg: 70rem; }",
    });
    assert.deepStrictEqual((await project.audit()).findings, [
        "a.html: The class '[&:has([data-on])]:rounded-md' can be written as 'has-data-on:rounded-md'",
    ]);
});

test("a redefined breakpoint withholds the variant rename", async (t) => {
    const project = await makeProject(t, {
        "a.html": `<i class="max-[64rem]:flex"></i>`,
        "app.css": "@theme { --breakpoint-lg: 70rem; }",
    });
    assert.deepStrictEqual((await project.audit()).findings, []);
});

test("--theme-css accepts a real entry file: plugins, config, @apply of unknown classes, @reference", async (t) => {
    const project = await makeProject(t, {
        "a.html": MARKUP,
        "app.css": [
            `@import "tailwindcss";`,
            `@plugin "daisyui" { themes: light; }`,
            `@config "./tailwind.config.js";`,
            `@custom-variant dark (&:is(.dark *));`,
            `@theme inline { --radius-lg: 10px; }`,
            `@layer base { .card { @apply animate-from-a-package; } }`,
            `@utility boxed { @apply also-from-a-package; }`,
        ].join("\n"),
        "component.css": `@reference "tailwindcss";\n@reference "./app.css";\n.x { @apply p-2; }`,
    });
    for (const entry of ["app.css", "component.css"]) {
        const audit = await project.audit("--theme-css", entry);
        assert.strictEqual(audit.exitCode, 1, audit.stderr);
        assert.deepStrictEqual(audit.findings, wAndRadius);
        assert.match(audit.stderr, /not running @plugin "daisyui"/);
        assert.match(audit.stderr, /not running @config "\.\/tailwind\.config\.js"/);
    }
});

test("a class prefix is read from the entry file and required", async (t) => {
    const before = `<div class="tw:w-[16px] tw:ml-2 tw:mr-2 tw:text-sm tw:leading-6 w-[16px] ml-2 mr-2"></div>`;
    const project = await makeProject(t, { "a.html": before, "app.css": `@import "tailwindcss" prefix(tw);` });
    assert.match((await project.audit()).stderr, /app\.css sets the class prefix "tw"/);

    const fixed = await project.run("--fix", "--theme-css", "app.css");
    assert.strictEqual(fixed.exitCode, 0, fixed.stdout + fixed.stderr);
    assert.strictEqual(await project.read("a.html"), `<div class="tw:w-4 tw:mx-2 tw:text-sm/6 w-[16px] ml-2 mr-2"></div>`);
});
