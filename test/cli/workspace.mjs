// A throwaway project for tests that run the CLI end to end.
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runNormwind } from "../../scripts/cli-harness.mjs";

export async function makeProject(t, files) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "normwind-cli-")));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const [name, contents] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), contents, "utf8");
    }
    const run = (...args) => runNormwind(args, root, { NORMWIND_DISABLE_DISK_CACHE: "1" });
    return {
        root,
        run,
        read: (name) => fs.readFile(path.join(root, name), "utf8"),
        write: (name, contents) => fs.writeFile(path.join(root, name), contents, "utf8"),
        // The audit as { exitCode, stderr, findings: ["file: message"] }.
        audit: async (...args) => {
            const result = await run("--json", ...args);
            const payload = JSON.parse(result.stdout);
            return { ...result, payload, findings: payload.findings.map((finding) => `${finding.filePath}: ${finding.message}`) };
        },
        git: (...args) => {
            const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "core.autocrlf=false", ...args], { cwd: root, encoding: "utf8" });
            if (result.status !== 0) {
                throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
            }
        },
    };
}
