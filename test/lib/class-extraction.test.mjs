import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { extractClassLikeStrings } from "../../lib/class-extraction.mjs";
import { resolveSarifTarget } from "../../action/index.mjs";

test("NW-07: non-UI TS with `export class UserService {}` skips @babel/parser", () => {
    // Intentionally invalid syntax after `export class UserService`: if @babel/parser
    // were triggered by the `class` keyword, analyzeClassSyntaxCached would throw.
    const nonUiTs = [
        "export class UserService {",
        "  // className without equals or colon should not trigger parsing",
        "  broken = (;",
        "}",
        "",
    ].join("\n");

    const extracted = extractClassLikeStrings(nonUiTs, { filePath: "UserService.ts" });
    assert.deepStrictEqual(extracted, []);
});

test("NW-07: className=, :class=, cn(...), and clsx(...) still extract class strings", () => {
    const jsx = `export const Box = () => <div className="px-4 py-4" />;`;
    assert.deepStrictEqual(
        extractClassLikeStrings(jsx, { filePath: "Box.tsx" }).map((m) => m.value),
        ["px-4 py-4"],
    );

    const vue = `<template><div :class="active ? 'px-4 py-4' : 'mt-2 mb-2'" /></template>`;
    assert.ok(
        extractClassLikeStrings(vue, { filePath: "Box.vue" })
            .map((m) => m.value)
            .includes("px-4 py-4"),
    );

    const cnCall = `export const c = cn("px-4 py-4");`;
    assert.deepStrictEqual(
        extractClassLikeStrings(cnCall, { filePath: "box.ts" }).map((m) => m.value),
        ["px-4 py-4"],
    );

    const clsxCall = `export const c = clsx("px-4 py-4");`;
    assert.deepStrictEqual(
        extractClassLikeStrings(clsxCall, { filePath: "box.ts" }).map((m) => m.value),
        ["px-4 py-4"],
    );
});

test("NW-05: resolveSarifTarget rejects traversal, symlink/junction escape, and accepts valid paths", async () => {
    const rawRoot = await fs.mkdtemp(path.join(os.tmpdir(), "normwind-sarif-target-"));
    const tempRoot = await fs.realpath(rawRoot);
    const workspace = path.join(tempRoot, "workspace");
    const outside = path.join(tempRoot, "outside");
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(outside, { recursive: true });

    try {
        await assert.rejects(
            () => resolveSarifTarget("../escape.sarif", { workspace, workingDirectory: workspace }),
            /must stay inside/,
        );

        await assert.rejects(
            () =>
                resolveSarifTarget(path.join(outside, "escape.sarif"), {
                    workspace,
                    workingDirectory: workspace,
                }),
            /must stay inside/,
        );

        const validTarget = await resolveSarifTarget("reports/nested/normwind.sarif", {
            workspace,
            workingDirectory: workspace,
        });
        assert.strictEqual(
            validTarget,
            path.join(workspace, "reports", "nested", "normwind.sarif"),
        );

        const linkedDir = path.join(workspace, "linked-out");
        let linked = false;
        try {
            await fs.symlink(outside, linkedDir, process.platform === "win32" ? "junction" : "dir");
            linked = true;
        } catch {
            linked = false;
        }
        if (linked) {
            await assert.rejects(
                () =>
                    resolveSarifTarget("linked-out/nested/escape.sarif", {
                        workspace,
                        workingDirectory: workspace,
                    }),
                /must stay inside GITHUB_WORKSPACE/,
            );
        }
    } finally {
        await fs.rm(tempRoot, { recursive: true, force: true });
    }
});
