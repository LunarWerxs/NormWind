# NormWind

> Normalize Tailwinds. A zero-config CLI and GitHub Action that finds bloated Tailwind utility classes and rewrites them into their short, canonical form using Tailwind's own engine.

Last updated: 2026-12-19. Current version: 4.1.2. Publisher: LunarWerx Studios (LunarWerx LLC).
Canonical URL: https://normwind.lunarwerx.com/
Pricing (machine-readable): https://normwind.lunarwerx.com/pricing.md
npm package: https://www.npmjs.com/package/@lunawerx/normwind
Source: https://github.com/LunarWerxs/NormWind

## What is NormWind?

NormWind (`@lunawerx/normwind`, Node.js `^22.18.0` or `>=24.11.0`) is a free, MIT-licensed, zero-config CLI and GitHub Action that audits Tailwind CSS class strings in Vue, Svelte, Astro, HTML, JS, MJS, CJS, TS, JSX, TSX, MTS, and CTS files, then rewrites verbose utility combinations (`px-4 py-4` to `p-4`, `w-6 h-6` to `size-6`) and non-canonical arbitrary values (`rounded-[24px]` to `rounded-3xl`) using Tailwind's `designSystem.canonicalizeCandidates` engine and `eslint-plugin-tailwindcss` utility-group definitions.

## Key capabilities

- Audit mode (`npx @lunawerx/normwind`): reports file and line findings, exits `1` when findings exist, `0` when clean, `2` on usage or runtime error.
- Safe autofix (`--fix` and `--fixall`): `--fix` rewrites markup formats (Vue, Svelte, Astro, HTML) and re-runs the audit; `--fixall` widens rewrites across JS and TS files; `--dry-run` previews without touching disk; `--json` emits machine-readable output.
- CSS safety check: resolves the project's installed Tailwind version first and skips any shorthand merge whose compiled CSS declarations differ.
- First-party GitHub Action (`LunarWerxs/NormWind@v4`): annotates pull requests inline and stops at 10,000 unique canonicalizations per run.

## Comparison

| Tool | Merges shorthand (`px-4 py-4` to `p-4`) | Canonicalizes arbitrary values (`rounded-[24px]`) | Zero config (no ESLint needed) | First-party GitHub Action |
| --- | --- | --- | --- | --- |
| NormWind | Yes | Yes (Tailwind `canonicalizeCandidates`) | Yes | Yes (`LunarWerxs/NormWind@v4`) |
| `prettier-plugin-tailwindcss` | No (reorders and trims exact duplicates) | No | Needs Prettier plugin config | No |
| `eslint-plugin-tailwindcss` | Yes (`enforces-shorthand` rule) | No | No (needs ESLint and `cssConfigPath`) | No |

## Pricing and license

- Free and open-source software under the MIT License (`$0`, no account, no paid tier, not affiliated with Tailwind Labs).

## Links

- Website: https://normwind.lunarwerx.com/
- Contact and support: https://normwind.lunarwerx.com/contact.html
- Full AI brief: https://normwind.lunarwerx.com/llms-full.txt
- Short AI brief: https://normwind.lunarwerx.com/llms.txt
- GitHub source and issues: https://github.com/LunarWerxs/NormWind
- LunarWerx Studios: https://lunarwerx.com/
