// Which files a run covers, and what it says about the ones it does not.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

import { makeProject } from "./workspace.mjs";

const FINDING = `<div class="ml-2 mr-2"></div>`;
const filesOf = (audit) => [...new Set(audit.payload.findings.map((finding) => finding.filePath))].sort();

test("ignore patterns follow .gitignore for slashes, and ! is refused aloud", async (t) => {
    const project = await makeProject(t, {
        "src/a.html": FINDING, "src/generated/b.html": FINDING, "lib/src/c.html": FINDING, "gen/d.html": FINDING,
    });
    const ignoring = async (pattern) => filesOf(await project.audit("--ignore", pattern));
    assert.deepStrictEqual(await ignoring("/src/"), ["gen/d.html", "lib/src/c.html"]);
    assert.deepStrictEqual(await ignoring("src"), ["gen/d.html"]);
    assert.deepStrictEqual(await ignoring("**/generated/"), ["gen/d.html", "lib/src/c.html", "src/a.html"]);
    assert.deepStrictEqual(await ignoring("src/*/"), ["gen/d.html", "lib/src/c.html", "src/a.html"]);
    const negated = await project.audit("--ignore", "!src");
    assert.strictEqual(filesOf(negated).length, 4);
    assert.match(negated.stderr, /"!src" has no effect/);
});

test("a target that matches nothing is named while the others are audited", async (t) => {
    const project = await makeProject(t, { "src/a.html": FINDING });
    const audit = await project.audit("src", "typo", "*.nope");
    assert.strictEqual(audit.exitCode, 1);
    assert.deepStrictEqual(filesOf(audit), ["src/a.html"]);
    assert.match(audit.stderr, /warning: matched no lintable files: typo, \*\.nope/);
    assert.deepStrictEqual(audit.payload.unmatchedTargets, ["typo", "*.nope"]);
});

test("a folder that is also linked keeps its own path, so --diff-base still sees it", async (t) => {
    const project = await makeProject(t, { "src/a.html": "<i></i>\n", ".gitignore": "app\n" });
    project.git("init", "-q", "-b", "main");
    project.git("add", ".");
    project.git("commit", "-qm", "base");
    try {
        await fs.symlink(path.join(project.root, "src"), path.join(project.root, "app"), "junction");
    } catch {
        t.skip("links are not available here");
        return;
    }
    await project.write("src/a.html", `<i></i>\n${FINDING}\n`);
    const audit = await project.audit("--diff-base", "main");
    assert.strictEqual(audit.exitCode, 1, audit.stderr);
    assert.deepStrictEqual(filesOf(audit), ["src/a.html"]);
    // Named by its link, the file is still the one git knows.
    assert.strictEqual((await project.audit("--diff-base", "main", "app/a.html")).exitCode, 1);
});

test("a run that skipped a file is not a successful SARIF run", async (t) => {
    const project = await makeProject(t, { "a.html": FINDING, "big.js": `const a = "x";${" ".repeat(5.3e6)}` });
    const result = await project.run("--reporter", "sarif");
    assert.strictEqual(result.exitCode, 2);
    assert.strictEqual(JSON.parse(result.stdout).runs[0].invocations[0].executionSuccessful, false);
    assert.match(result.stderr, /list it in \.normwindignore or pass --ignore/);
});

test("--dry-run cannot update a baseline", async (t) => {
    const project = await makeProject(t, { "a.html": FINDING });
    const result = await project.run("--fix", "--dry-run", "--baseline", "b.json", "--update-baseline");
    assert.strictEqual(result.exitCode, 2);
    assert.match(result.stderr, /cannot be combined with --dry-run/);
    await assert.rejects(project.read("b.json"));
});
