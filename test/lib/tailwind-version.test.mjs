import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { certainMajor, readProjectTailwind } from "../../action/tailwind-version.mjs";
import { getKnownCanonicalClass, setTailwindVersion } from "../../lib/tokens.mjs";

const isInside = (parent, child) => {
    const relative = path.relative(parent, child);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
};

test("only a range that pins the major is a certain one", () => {
    const majors = { "^3.4.0": 3, "~3.4": 3, "3": 3, "3.x": 3, "^4.0.0-beta.1": 4, "^4.1.2": 4, ">=3": null, "^3 || ^4": null, "latest": null, "catalog:": null, "npm:x@3.0.0": null };
    for (const [range, major] of Object.entries(majors)) {
        assert.strictEqual(certainMajor({ range }), major, range);
    }
    assert.strictEqual(certainMajor(null), null);
});

test("installed beats declared, nearest beats parent, and nothing outside the workspace is read", async (t) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "normwind-version-")));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const workspace = path.join(root, "ws");
    const app = path.join(workspace, "app");
    const put = async (file, value) => {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, JSON.stringify(value));
    };
    const read = () => readProjectTailwind({ workspace, workingDirectory: app, isInside });
    await put(path.join(root, "package.json"), { dependencies: { tailwindcss: "3.0.0" } });
    await put(path.join(app, "package.json"), { name: "app" });
    assert.strictEqual(await read(), null);
    await put(path.join(workspace, "package.json"), { devDependencies: { tailwindcss: "^3.4.0" } });
    assert.deepStrictEqual(await read(), { range: "^3.4.0" });
    await put(path.join(app, "package.json"), { dependencies: { tailwindcss: "4.0.9" } });
    assert.deepStrictEqual(await read(), { version: "4.0.9" });
    await put(path.join(app, "node_modules/tailwindcss/package.json"), { version: "4.1.0" });
    assert.deepStrictEqual(await read(), { version: "4.1.0" });
});

test("wrap-break-word is suggested from Tailwind 4.1 on", (t) => {
    t.after(() => setTailwindVersion("4.3.5"));
    setTailwindVersion("4.0.17");
    assert.strictEqual(getKnownCanonicalClass("break-words"), null);
    setTailwindVersion("4.1.0");
    assert.strictEqual(getKnownCanonicalClass("break-words"), "wrap-break-word");
});
