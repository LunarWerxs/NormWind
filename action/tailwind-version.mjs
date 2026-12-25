// Which Tailwind the audited project uses, read as plain JSON.
//
// The Action judges with its own bundled Tailwind and never loads the project's
// (an untrusted pull request's code). The version number is still worth
// knowing: every rule here is a v4 rule, so a v3 project must be refused, the
// way the CLI refuses one.

import fs from "node:fs/promises";
import path from "node:path";

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

async function readPackageJson(filePath, isAllowed) {
    try {
        const realPath = await fs.realpath(filePath);
        const stats = await fs.stat(realPath);
        if (!isAllowed(realPath) || !stats.isFile() || stats.size > MAX_PACKAGE_JSON_BYTES) {
            return null;
        }
        return JSON.parse(await fs.readFile(realPath, "utf8"));
    } catch {
        return null;
    }
}

// Installed beats declared, and the nearest package.json beats its parents.
// Returns { version } for an exact version, { range } for a declared range, or
// null when the project names no Tailwind.
export async function readProjectTailwind({ workspace, workingDirectory, isInside }) {
    const isAllowed = (realPath) => isInside(workspace, realPath);
    for (let directory = workingDirectory; isInside(workspace, directory); directory = path.dirname(directory)) {
        const installed = await readPackageJson(path.join(directory, "node_modules", "tailwindcss", "package.json"), isAllowed);
        if (typeof installed?.version === "string") {
            return { version: installed.version };
        }
        const manifest = await readPackageJson(path.join(directory, "package.json"), isAllowed);
        const range = DEPENDENCY_FIELDS.map((field) => manifest?.[field]?.tailwindcss).find((value) => typeof value === "string");
        if (range !== undefined) {
            return /^=?v?\d+\.\d+\.\d+$/.test(range.trim()) ? { version: range.trim().replace(/^=?v?/, "") } : { range: range.trim() };
        }
        if (path.dirname(directory) === directory) {
            break;
        }
    }
    return null;
}

// The major version a project is certainly on, or null when a range leaves it
// open (`>=3`, `latest`, `catalog:`).
export function certainMajor(tailwind) {
    const text = tailwind?.version ?? tailwind?.range ?? "";
    const match = /^[\^~]?\s*v?(\d+)(?:\.[\dx*]+){0,2}(?:-[\w.-]+)?$/.exec(text);
    return match ? Number(match[1]) : null;
}
