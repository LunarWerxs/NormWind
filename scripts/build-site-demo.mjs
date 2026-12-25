#!/usr/bin/env bun
/**
 * Bundles NormWind's own fixer for the landing-page demo.
 *
 * The demo is not a reimplementation: the page runs lib/fix.mjs (the --fix path) and the pinned
 * Tailwind engine, unchanged, in a Web Worker. The only things swapped out are the Node built-ins,
 * which become the small in-memory stand-ins below, so nothing a visitor pastes leaves the tab.
 *
 *   bun scripts/build-site-demo.mjs [--deps <dir with node_modules>]
 *
 * Writes docs/assets/normwind-worker.js. Re-run it after changing lib/ or bumping tailwindcss.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const depsFlag = process.argv.indexOf("--deps");
const DEPS = depsFlag > 0 ? resolve(process.argv[depsFlag + 1]) : ROOT;
const fromDeps = createRequire(join(DEPS, "package.json"));
const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const TAILWIND_CSS = readFileSync(fromDeps.resolve("tailwindcss/index.css"), "utf8");
const TAILWIND_VERSION = JSON.parse(readFileSync(fromDeps.resolve("tailwindcss/package.json"), "utf8")).version;

const SHIMS = {
    process: `export default { env: { NORMWIND_FORCE_BUNDLED_RUNTIME: "1" }, cwd: () => "/", platform: "browser", pid: 1, argv: [], execPath: "" };`,
    // One in-memory disk. applyFixes reads, rewrites through a temp file and renames, as it does on a real one.
    "fs/promises": `
        const text = (s) => ({ toString: () => s });
        export const files = new Map([["/tailwindcss/index.css", ${JSON.stringify(TAILWIND_CSS)}]]);
        const need = (p) => { if (!files.has(p)) throw Object.assign(new Error("ENOENT: " + p), { code: "ENOENT" }); return files.get(p); };
        const stat = async (p) => ({ size: need(p).length, mode: 0, isFile: () => true, isSymbolicLink: () => false });
        export default {
            stat, lstat: stat,
            readFile: async (p, enc) => (enc ? need(p) : text(need(p))),
            writeFile: async (p, s) => { files.set(p, s); },
            rename: async (a, b) => { files.set(b, need(a)); files.delete(a); },
            rm: async (p) => { files.delete(p); },
            chmod: async () => {}, realpath: async (p) => p, mkdir: async () => {},
        };`,
    module: `
        export const createRequire = () => Object.assign(
            (id) => { if (id === "../package.json") return { version: ${JSON.stringify(VERSION)} }; throw new Error("not bundled: " + id); },
            { resolve: (id) => { if (id === "tailwindcss/index.css") return "/tailwindcss/index.css"; throw new Error("not bundled: " + id); } },
        );`,
    crypto: `export const createHash = () => ({ update() { return this; }, digest: () => "" });`,
    url: `export const fileURLToPath = () => "/normwind/lib/x.mjs";`,
    path: `
        const norm = (p) => { const out = []; for (const s of p.split("/")) { if (s === "..") out.pop(); else if (s && s !== ".") out.push(s); } return "/" + out.join("/"); };
        const basename = (p) => p.slice(p.lastIndexOf("/") + 1);
        const path = {
            sep: "/", basename,
            resolve: (...a) => norm(a.reduce((x, y) => (y.startsWith("/") ? y : x + "/" + y), "/")),
            join: (...a) => norm(a.join("/")),
            dirname: (p) => p.slice(0, p.lastIndexOf("/")) || "/",
            extname: (p) => { const b = basename(p), i = b.lastIndexOf("."); return i > 0 ? b.slice(i) : ""; },
            relative: (a, b) => (b.startsWith(a + "/") ? b.slice(a.length + 1) : b),
            isAbsolute: (p) => p.startsWith("/"),
        };
        export default path;`,
};

const ENTRY = `
import { files } from "node:fs/promises";
import { applyFixes } from ${JSON.stringify(join(ROOT, "lib/fix.mjs"))};
import { loadTailwindDesignSystem } from ${JSON.stringify(join(ROOT, "lib/design-system.mjs"))};
import { winningDeclarations } from ${JSON.stringify(join(ROOT, "lib/css.mjs"))};
import { parseFixToken } from ${JSON.stringify(join(ROOT, "lib/tokens.mjs"))};

// applyFixes only uses Buffer to prove a file is valid UTF-8; page text always is.
globalThis.Buffer = { from: () => ({ equals: () => true }) };

// Which of the removed classes each new class stands for. Display only: the rewrite is already done.
function explain(design, before, after) {
    const props = new Map();
    const propsOf = (raw) => {
        if (!props.has(raw)) {
            const declarations = winningDeclarations(design, [raw]);
            props.set(raw, declarations ? new Set([...declarations.keys()].filter((p) => !p.startsWith("--")).map((p) => p.replace(/^inset-(top|right|bottom|left)$/, "$1"))) : new Set());
        }
        return props.get(raw);
    };
    const scope = (raw) => { const t = parseFixToken(raw); return t ? t.variants + "|" + t.important : raw; };
    const count = (list) => list.reduce((m, t) => m.set(t, (m.get(t) || 0) + 1), new Map());
    const kept = count(after);
    const removed = [];
    before.forEach((raw, index) => { if (kept.get(raw) > 0) kept.set(raw, kept.get(raw) - 1); else removed.push({ raw, index }); });
    const had = count(before);
    const steps = [];
    after.forEach((raw, index) => {
        if (had.get(raw) > 0) { had.set(raw, had.get(raw) - 1); return; }
        const target = propsOf(raw);
        const from = removed.filter((r) => !r.used && scope(r.raw) === scope(raw) && propsOf(r.raw).size > 0 && [...propsOf(r.raw)].every((p) => target.has(p)));
        // A renamed variant (max-[64rem]: to max-lg:) changes the scope, so match it on what it sets:
        // every class of one old scope that sets part of it.
        if (from.length === 0) {
            const covered = removed.filter((r) => !r.used && propsOf(r.raw).size > 0 && [...propsOf(r.raw)].every((p) => target.has(p)));
            from.push(...covered.filter((r) => scope(r.raw) === scope(covered[0].raw)));
        }
        from.forEach((r) => { r.used = true; });
        steps.push({ to: raw, toIndex: index, from: from.map((r) => r.raw), fromIndex: from.map((r) => r.index) });
    });
    return steps;
}

const split = (s) => s.trim().split(/\\s+/).filter(Boolean);
let run = 0;
async function clean({ mode, text }) {
    const name = "/demo/" + (run += 1) + (mode === "jsx" ? ".jsx" : ".html");
    const quote = text.includes('"') ? "'" : '"';
    const head = "<div class=" + quote;
    files.set(name, mode === "classes" ? head + text + quote + "></div>" : text);
    const report = await applyFixes([name], { fixAll: true, quiet: true });
    const out = files.get(name);
    files.delete(name);
    if (report.failed || report.skipped) throw new Error("NormWind could not read that text.");
    if (mode !== "classes") return { out };
    const result = out.slice(head.length, -(quote + "></div>").length);
    const { designSystem } = await loadTailwindDesignSystem();
    const before = split(text);
    const known = before.filter((raw) => { try { return Boolean(designSystem.candidatesToCss([raw])[0]); } catch { return false; } }).length;
    return { out: result, steps: explain(designSystem, before, split(result)), known };
}

self.onmessage = async ({ data }) => {
    try {
        self.postMessage({ id: data.id, ...(await clean(data)) });
    } catch (error) {
        self.postMessage({ id: data.id, error: String(error && error.message || error) });
    }
};
loadTailwindDesignSystem().then(async () => {
    self.postMessage({ ready: true, normwind: ${JSON.stringify(VERSION)}, tailwind: ${JSON.stringify(TAILWIND_VERSION)} });
    // Tailwind builds its lookup tables on the first question. Ask one now, so the visitor's is quick.
    await clean({ mode: "classes", text: "w-[100%] px-1 py-1" });
    self.postMessage({ warm: true });
}, (error) => self.postMessage({ ready: false, error: String(error) }));
`;

// The samples on the page, answered here by the same bundle so they appear without waiting for the engine.
const SAMPLES = [
    "flex flex-col w-[100%] pl-6 pr-6 pt-4 pb-4 mt-[8px] mb-[8px] rounded-[24px] border-t border-b border-l border-r text-sm leading-6 overflow-x-hidden overflow-y-hidden",
    "fixed top-0 right-0 bottom-0 left-0 w-[100%] h-[100%] content-center justify-center p-[1rem] max-[64rem]:px-2 max-[64rem]:py-2",
    "inline-flex pl-[16px] pr-[16px] pt-[8px] pb-[8px] gap-x-2 gap-y-2 rounded-[8px] text-sm leading-5 !font-bold hover:pl-5 hover:pr-5",
    "block w-[100%] overflow-hidden text-ellipsis whitespace-nowrap text-base leading-6 pt-[4px] pb-[4px]",
    "px-4 py-4", "pl-2 pr-2", "mt-3 mb-3", "w-6 h-6", "left-0 right-0", "content-center justify-center", "overflow-x-hidden overflow-y-hidden",
    "rounded-[24px]", "w-[100%]", "h-[1.5rem]", "p-[1rem]", "m-[8px]",
    "ml-2 mr-2 mx-16",
];

const built = await Bun.build({
    entrypoints: ["site-demo-entry"],
    target: "browser",
    format: "iife",
    minify: true,
    define: { "import.meta.url": '"file:///normwind"', "process.env.NODE_ENV": '"production"', "process.env.FEATURES_ENV": '"stable"', "process.env.DEBUG": '""' },
    plugins: [{
        name: "normwind-in-a-tab",
        setup(build) {
            build.onResolve({ filter: /^site-demo-entry$/ }, () => ({ path: "entry", namespace: "demo" }));
            build.onLoad({ filter: /.*/, namespace: "demo" }, () => ({ contents: ENTRY, loader: "js", resolveDir: ROOT }));
            build.onResolve({ filter: /^node:/ }, ({ path }) => {
                const name = path.slice(5);
                if (!(name in SHIMS)) throw new Error(`no browser stand-in for ${path}`);
                return { path: name, namespace: "node-shim" };
            });
            build.onLoad({ filter: /.*/, namespace: "node-shim" }, ({ path }) => ({ contents: SHIMS[path], loader: "js" }));
            build.onResolve({ filter: /^(tailwindcss|@babel\/parser)(\/|$)/ }, ({ path }) => ({
                path: path === "tailwindcss" ? fromDeps.resolve(path).replace(/lib\.js$/, "lib.mjs") : fromDeps.resolve(path),
            }));
        },
    }],
});
if (!built.success) {
    console.error(built.logs.join("\n"));
    process.exit(1);
}
const notice = `/*! NormWind ${VERSION} (MIT, LunarWerx), with tailwindcss ${TAILWIND_VERSION} and @babel/parser (both MIT). Built by scripts/build-site-demo.mjs; do not edit. */\n`;
const code = notice + (await built.outputs[0].text());
const target = join(ROOT, "docs/assets/normwind-worker.js");
writeFileSync(target, code);

const answers = {};
let settle;
const ready = new Promise((done) => { settle = done; });
let deliver;
const tab = { postMessage: (m) => { if (m.warm || m.ready === false) settle(m); else if (!m.ready) deliver(m); } };
const { Buffer: realBuffer } = globalThis;
new Function("self", code)(tab);
if (!(await ready).warm) throw new Error("the bundled engine did not start");
for (const text of SAMPLES) {
    const answer = await new Promise((done) => { deliver = done; tab.onmessage({ data: { id: 0, mode: "classes", text } }); });
    if (answer.error) throw new Error(answer.error);
    answers[text] = { out: answer.out, steps: answer.steps.map(({ to, toIndex, fromIndex }) => [to, toIndex, fromIndex]) };
}
globalThis.Buffer = realBuffer;
const page = join(ROOT, "docs/index.html");
// The page names the version this bundle was built from.
const named = /(NormWind )\d+\.\d+\.\d+('s own <code>--fix<\/code> code)/;
const html = readFileSync(page, "utf8").replace(named, `$1${VERSION}$2`);
if (!named.test(html)) throw new Error("docs/index.html no longer names the demo's version");
const slot = /(<script type="application\/json" id="nw-samples">)[\s\S]*?(<\/script>)/;
if (slot.test(html)) writeFileSync(page, html.replace(slot, (_, open, close) => open + JSON.stringify(answers) + close));
else console.log("docs/index.html has no nw-samples slot; samples not written.");
if (process.argv.includes("--print")) console.log(JSON.stringify(answers, null, 1));
console.log(`site demo: ${Math.round(code.length / 1024)} KB, ${Math.round(Bun.gzipSync(Buffer.from(code)).length / 1024)} KB gzipped`);
