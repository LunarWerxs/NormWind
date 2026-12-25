// What --fixall writes for class lists that are only partly static. Each case
// was a wrong rewrite, or a finding --fixall could not act on, before 4.2.
import test from "node:test";
import assert from "node:assert/strict";

import { makeProject } from "./workspace.mjs";

// name -> [file extension, before, after]
const CASES = {
    "classes on both sides of a Svelte expression merge": ["svelte",
        `<div class="h-full w-full {open ? 'mx-2 my-2' : ''}"></div>`,
        `<div class="size-full {open ? 'm-2' : ''}"></div>`],
    "a Svelte branch that would lose to the merge blocks it": ["svelte",
        `<div class="ml-2 mr-2 {wide ? 'mx-8' : ''}"></div>`, null],
    "classes in different template branches never merge": ["html",
        `<div class="ml-2 {{ if .x }} mr-2 {{ else }} p-1 {{ end }}"></div>`, null],
    "classes inside one template branch merge": ["html",
        `<div class="flex {{ if .x }} pt-2 pb-2 {{ end }}"></div>`,
        `<div class="flex {{ if .x }} py-2 {{ end }}"></div>`],
    "a class outside a template block blocks a merge inside it": ["html",
        `<p class="mx-8 {% if a %} ml-2 mr-2 {% endif %}"></p>`, null],
    "arguments of cn() never merge with each other": ["vue",
        `<template><div :class="cn('bg-white w-3/4', side && 'ml-2 h-full', top && 'mr-2')" /></template>`, null],
    "a stray < in text does not end the scan": ["html",
        `<p>a < b</p><p>1 <- 2</p><div class="ml-2 mr-2"></div>`,
        `<p>a < b</p><p>1 <- 2</p><div class="mx-2"></div>`],
    "clsx object keys are class lists": ["tsx",
        `export const a = clsx({ "px-4 py-4": x, "w-4 h-4": z });`,
        `export const a = clsx({ "p-4": x, "size-4": z });`],
    "an object key is not rewritten into one that exists": ["tsx",
        `export const a = clsx({ "px-4 py-4": x, "p-4": y });`, null],
    "cva variant names are not class lists": ["tsx",
        `export const b = cva("flex", { variants: { "px-4 py-4": { x: "mt-2 mb-2" } } });`,
        `export const b = cva("flex", { variants: { "px-4 py-4": { x: "my-2" } } });`],
    "child variants *: and **: are handled": ["tsx",
        `export const c = <p className="*:ml-2 *:mr-2 **:p-[16px]" />;`,
        `export const c = <p className="*:mx-2 **:p-4" />;`],
    "Astro frontmatter and class:list are handled": ["astro",
        `---\nconst k = cn("px-4 py-4");\n---\n<div class:list={["ml-2 mr-2", { "w-4 h-4": a }]} />`,
        `---\nconst k = cn("p-4");\n---\n<div class:list={["mx-2", { "size-4": a }]} />`],
    // A merged class is emitted earlier than the longhands it replaces, so a
    // logical class already in the list would start winning.
    "ms-* blocks ml/mr": ["html", `<p class="ms-8 ml-2 mr-2"></p>`, null],
    "ps-* blocks pl/pr": ["html", `<p class="ps-6 pl-2 pr-2"></p>`, null],
    "rounded-l-* blocks corner merges": ["html", `<p class="rounded-l-lg rounded-tl-none rounded-tr-none"></p>`, null],
    "border-s-* blocks border-l/r": ["html", `<p class="border-s-2 border-l-0 border-r-0"></p>`, null],
    "start-* blocks left/right": ["html", `<p class="start-4 left-2 right-2"></p>`, null],
    "a marker class such as group does not block a merge": ["html",
        `<p class="group ml-2 mr-2"></p>`, `<p class="group mx-2"></p>`],
    "a project color does not block a margin merge": ["html",
        `<p class="bg-brand-50 ms-auto -mx-1.5 -my-1.5"></p>`, `<p class="bg-brand-50 ms-auto -m-1.5"></p>`],
    "merges only Tailwind's own collapse knows are found": ["html",
        `<p class="scroll-mt-2 scroll-mb-2 skew-x-2 skew-y-2 text-sm leading-6 -translate-x-1/2 -translate-y-1/2"></p>`,
        `<p class="scroll-my-2 skew-2 text-sm/6 -translate-1/2"></p>`],
    "an unknown class of the same kind does": ["html",
        `<p class="ms-auto mx-gutter -mx-1.5 -my-1.5"></p>`, null],
    "a mistyped variant does not hide the rest of the list": ["html",
        `<p class="[&+]*:[code]:text-xl [&+h3]:!mt-6"></p>`, `<p class="[&+]*:[code]:text-xl [&+h3]:mt-6!"></p>`],
    "a merge can produce an arbitrary value that needs its own rewrite": ["html",
        `<p class="px-[16px] py-[16px]"></p>`, `<p class="p-4"></p>`],
};

test("--fixall rewrites partly dynamic class lists correctly", async (t) => {
    const entries = Object.entries(CASES).map(([name, [extension, before, after]], index) => ({
        name, file: `case${index}.${extension}`, before, after: after ?? before,
    }));
    const project = await makeProject(t, Object.fromEntries(entries.map(({ file, before }) => [file, before])));
    const fixed = await project.run("--fixall", "--json");
    for (const { name, file, after } of entries) {
        await t.test(name, async () => assert.strictEqual(await project.read(file), after));
    }

    await t.test("every rewritten file is named, and no other", () => {
        const named = [...fixed.stderr.matchAll(/^normwinds: rewrote (.+)$/gm)].map((match) => match[1]).sort();
        assert.deepStrictEqual(named, entries.filter(({ before, after }) => before !== after).map(({ file }) => file).sort());
        assert.match(fixed.stderr, new RegExp(`fix summary: ${named.length} fixed, 0 skipped, 0 failed`));
    });
    await t.test("a second --fixall changes nothing", async () => {
        await project.run("--fixall", "--json");
        for (const { file, after } of entries) {
            assert.strictEqual(await project.read(file), after);
        }
    });
});
