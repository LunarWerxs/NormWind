// WHY: Tailwind's own collapse (lib/engine-collapse.mjs) adds shorthand merges
// on top of the family table. These tests pin the
// seam between the two against the real bundled engine:
// - contract: for the merges the table has always made, the engine proposes the
//   same shorthand from the same sources (a Tailwind upgrade that stops
//   collapsing one fails here);
// - contract: the engine only adds; a table finding survives whatever the
//   engine answers, and a table family's rules stay the table's call;
// - regression: a class the engine does not know is never counted as merged
//   away, which would make --fix delete it from the class list.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CANONICAL_MEMO } from "../../lib/canonical-cache.mjs";
import { CSS_LONGHAND_EXPANSIONS } from "../../lib/css.mjs";
import { buildCollapseKey, computeCollapseMerges, engineSupportsCollapse, mayCollapse } from "../../lib/engine-collapse.mjs";
import { detectFamilyShorthand, mergeFixFamilyShorthand } from "../../lib/shorthand.mjs";
import { parseClassToken } from "../../lib/tokens.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

let designSystem;

before(async () => {
    const require_ = createRequire(path.join(REPO_ROOT, "package.json"));
    const tailwindModule = await import(pathToFileURL(require_.resolve("tailwindcss")).href);
    const tailwind = tailwindModule.__unstable__loadDesignSystem ? tailwindModule : tailwindModule.default;
    const indexCssPath = require_.resolve("tailwindcss/index.css");
    designSystem = await tailwind.__unstable__loadDesignSystem(
        await fs.readFile(indexCssPath, "utf8"),
        { from: indexCssPath },
    );
});

// The table's answer for one class list: every shorthand target it reports.
// No merge-safety probe, so the engine path answers only from memo entries a
// test seeded; otherwise detectFamilyShorthand runs the family table alone.
function tableTargets(classes) {
    const found = new Map();
    detectFamilyShorthand(new Map([["|0", classes.map(parseClassToken)]]), "x.html", 1, 1, found, null);
    return [...found.values()].map((entry) => /by the '([^']+)' shorthand/.exec(entry.message)[1]);
}

const TABLE_PARITY_CASES = [
    ["px-4", "py-4"],
    ["ml-2", "mr-2"],
    ["mt-2", "mb-2"],
    ["mt-2", "mr-2", "mb-2", "ml-2"],
    ["-mt-2", "-mb-2"],
    ["gap-x-2", "gap-y-2"],
    ["border-t-2", "border-b-2"],
    ["rounded-tl-lg", "rounded-tr-lg"],
    ["inset-x-0", "inset-y-0"],
];

test("the bundled Tailwind supports the collapse option", () => {
    assert.strictEqual(engineSupportsCollapse(designSystem), true);
});

for (const classes of TABLE_PARITY_CASES) {
    test(`engine collapse matches the family table: ${classes.join(" ")}`, () => {
        const table = tableTargets(classes);
        assert.ok(table.length > 0, "the table itself reports a merge for this case");
        const { merges } = computeCollapseMerges(designSystem, classes);
        assert.strictEqual(merges.length, 1);
        assert.deepStrictEqual([...merges[0].sources].sort(), [...classes].sort());
        assert.ok(
            table.includes(merges[0].target),
            `engine target ${merges[0].target} is not among the table's ${table.join(", ")}`,
        );
    });
}

test("engine collapse never counts an unknown class as a merge source", () => {
    const { merges } = computeCollapseMerges(designSystem, ["card", "px-4", "py-4"]);
    assert.deepStrictEqual(merges, [{ target: "p-4", sources: ["px-4", "py-4"] }]);
});

// Stand-in engine answers, seeded straight into the memo the way
// resolvePendingCollapses records them ("_" = nothing to collapse), so these
// cases pin shorthand.mjs's precedence rules whatever the bundled engine does.
const SEEDED_COLLAPSES = [
    [["rounded-t-xl", "rounded-r-xl", "rounded-b-xl", "rounded-l-xl"], "_"],
    [["border-l", "border-r"], "_"],
    [["text-sm", "leading-6"], `${encodeURIComponent("text-sm/6")}=text-sm+leading-6`],
    [["rounded-t-md", "rounded-b-md"], "rounded-md=rounded-t-md+rounded-b-md"],
];

function seedCollapses() {
    for (const [utilities, value] of SEEDED_COLLAPSES) {
        CANONICAL_MEMO.set(buildCollapseKey(utilities), value);
    }
}

after(() => {
    for (const [utilities] of SEEDED_COLLAPSES) {
        CANONICAL_MEMO.delete(buildCollapseKey(utilities));
    }
});

// Regression: the reverted first cut let an engine answer replace the table for
// the whole group, and the corners fixture lost exactly these findings.
test("an engine answer never drops a finding the table makes", () => {
    seedCollapses();
    assert.deepStrictEqual(tableTargets(["rounded-t-xl", "rounded-r-xl", "rounded-b-xl", "rounded-l-xl"]), ["rounded-xl"]);
    assert.deepStrictEqual(tableTargets(["border-l", "border-r"]), ["border-x"]);
    const tokens = ["rounded-t-xl", "rounded-r-xl", "rounded-b-xl", "rounded-l-xl"];
    mergeFixFamilyShorthand(tokens);
    assert.deepStrictEqual(tokens, ["rounded-xl"]);
});

test("an engine merge the table misses is added on both the audit and fix side", () => {
    seedCollapses();
    assert.deepStrictEqual(tableTargets(["text-sm", "leading-6"]), ["text-sm/6"]);
    const tokens = ["text-sm", "leading-6"];
    assert.strictEqual(mergeFixFamilyShorthand(tokens), true);
    assert.deepStrictEqual(tokens, ["text-sm/6"]);
});

// The radius family has no t+b -> all rule on purpose (see the corners
// fixture); an engine collapse inside one table family must not override it.
test("an engine merge inside one table family stays the table's call", () => {
    seedCollapses();
    assert.deepStrictEqual(tableTargets(["rounded-t-md", "rounded-b-md"]), []);
    const tokens = ["rounded-t-md", "rounded-b-md"];
    assert.strictEqual(mergeFixFamilyShorthand(tokens), false);
});

// WHY: the real engine may pass an unknown class through, which would let the
// test above pass without the `known` filter. This stub engine drops it from
// its output, the shape in which a missing filter would hand "card" to --fix
// as a merge source.
test("engine collapse ignores an unknown class the engine drops", () => {
    const stub = {
        canonicalizeCandidates: (list) => {
            const kept = list.filter((utility) => utility !== "card");
            return kept.includes("px-4") && kept.includes("py-4")
                ? ["p-4", ...kept.filter((utility) => utility !== "px-4" && utility !== "py-4")]
                : kept;
        },
        candidatesToCss: (list) => list.map((utility) => (utility === "card" ? null : `.${utility}{}`)),
    };
    const { merges } = computeCollapseMerges(stub, ["card", "px-4", "py-4"]);
    assert.deepStrictEqual(merges, [{ target: "p-4", sources: ["px-4", "py-4"] }]);
});

test("NW-03: text-sm leading-6 text-gray-500 collapses text-sm + leading-6 to text-sm/6", () => {
    const { merges } = computeCollapseMerges(designSystem, ["text-sm", "leading-6", "text-gray-500"]);
    assert.deepStrictEqual(merges, [{ target: "text-sm/6", sources: ["text-sm", "leading-6"] }]);
});

test("NW-04: cssOf memoizes candidatesToCss per designSystem across repeated collapse calls", () => {
    let calls = 0;
    const countedSystem = {
        canonicalizeCandidates: (list, opts) => designSystem.canonicalizeCandidates(list, opts),
        candidatesToCss: (list) => {
            calls += 1;
            return designSystem.candidatesToCss(list);
        },
    };
    computeCollapseMerges(countedSystem, ["px-4", "py-4"]);
    const afterFirst = calls;
    assert.ok(afterFirst > 0, "expected initial candidatesToCss lookups");

    computeCollapseMerges(countedSystem, ["px-4", "py-4"]);
    assert.strictEqual(calls, afterFirst, "expected repeated utilities to hit WeakMap cssOf cache");
});

// mayCollapse answers "nothing to fold" without asking the engine. Every pair
// of utilities that could fold is put to the engine here, so a Tailwind upgrade
// that learns a new fold fails this test instead of silently losing findings.
//
// A pair can only fold into a utility that sets exactly the properties the two
// set together, or (`text-sm/6`) when both set a common one. Utilities are
// grouped by the properties they set, and each pair of groups that qualifies is
// asked with a few equal and unequal values.
test("mayCollapse misses no pair the engine folds beyond the family table", () => {
    const names = designSystem.getClassList().map(([name]) => name)
        .filter((name) => !/-(?:\d*[1-9]50|[1-9]00)(?:\/|$)/.test(name));
    const css = designSystem.candidatesToCss(names);
    const groups = new Map();
    names.forEach((name, index) => {
        const properties = new Set();
        for (const [, property] of (css[index] ?? "").replace(/@property[^{]*\{[^}]*\}/g, "").matchAll(/[{;]\s*([\w-]+):/g)) {
            for (const longhand of CSS_LONGHAND_EXPANSIONS.get(property) ?? [property]) {
                properties.add(longhand);
            }
        }
        const key = [...properties].sort().join();
        if (key && !groups.has(key)) {
            groups.set(key, { properties, names: [] });
        }
        groups.get(key)?.names.push(name);
    });
    const suffixOf = (name) => name.slice(name.lastIndexOf("-") + 1);
    const sampleNames = ({ names: all }) => [...new Set(["0", "2", "lg", "auto", "1/2", "full"]
        .map((suffix) => all.find((name) => suffixOf(name) === suffix)).filter(Boolean).concat(all[0]))].slice(0, 3);

    const missed = [];
    let asked = 0;
    const entries = [...groups.values()];
    for (let a = 0; a < entries.length; a += 1) {
        for (let b = a + 1; b < entries.length; b += 1) {
            const [first, second] = [entries[a].properties, entries[b].properties];
            const union = new Set([...first, ...second]);
            const isWider = union.size > first.size && union.size > second.size;
            const overlaps = union.size < first.size + second.size;
            if (!isWider || !(overlaps || groups.has([...union].sort().join()))) {
                continue;
            }
            for (const left of sampleNames(entries[a])) {
                for (const right of sampleNames(entries[b])) {
                    asked += 1;
                    for (const { target, sources } of computeCollapseMerges(designSystem, [left, right]).merges ?? []) {
                        const ownedByRule = /^(?:size|place-(?:content|items|self))-/.test(target) || tableTargets(sources).length > 0;
                        if (!ownedByRule && !mayCollapse(sources)) {
                            missed.push(`${sources.join(" ")} -> ${target}`);
                        }
                    }
                }
            }
        }
    }
    assert.ok(asked > 200, `only ${asked} pairs asked`);
    assert.deepStrictEqual(missed, []);
});
