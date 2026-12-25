// The shorthand engine: what may be merged, and the merge itself.
//
// Audit and fix read ONE planner. planFamilyMerges, planSizeMerges,
// planCompositeMerges and planEngineCollapse each answer "which merges does
// this variant group allow", as a list of { sources, targetUtility }. The audit
// reports every one of them; the fixer applies them and asks again until
// nothing is left. Neither side holds a rule of its own, so "audit clean" and
// "fix is a no-op" cannot drift apart.

import path from "node:path";
import process from "node:process";
import {
    formatClass,
    getUtilityBodyCandidates,
    hasClassPrefix,
    matchUtilityToBody,
    parseFixToken,
    parseToken,
} from "./tokens.mjs";
import { lookupEngineCollapse } from "./engine-collapse.mjs";
import { mergeHasValueConflict, mergeIsRenderSafe, replaceMergedRaws } from "./merge-safety.mjs";
import { COMPLEX_EQUIVALENCES, conflictRoot, getShorthandFamilies } from "./shorthand-families.mjs";
import { isTemplateHole } from "./text.mjs";

function toRelative(filePath) {
    // Forward slashes regardless of platform so findings' filePath is stable
    // for CI tooling and matches normalizeRelativePath's convention.
    const relative = path.relative(process.cwd(), filePath).replace(/\\/g, "/");
    return relative || filePath;
}

function maybePushFinding(found, entry) {
    const key = `${entry.filePath}:${entry.line}:${entry.column}:${entry.message}`;
    if (!found.has(key)) {
        found.set(key, entry);
    }
}

// ---------------------------------------------------------------------------
// Groups: the tokens that may take part in a merge
// ---------------------------------------------------------------------------

// Group a class list by variant prefix and important marker: only tokens of one
// group can merge.
//
// `siblings` are classes the same attribute can add around this list (the other
// branches of a template conditional, a string inside an interpolation). Where
// they overlap a token's property, nobody can say which one wins, so that token
// takes no part in any merge. A template hole is not a class at all, and a class
// without the project's prefix is not Tailwind's.
function groupMergeCandidates(tokens, siblings = []) {
    const frozenRoots = new Set(siblings.map((raw) => conflictRoot(parseToken(raw).utility)));
    const groups = new Map();
    for (const token of tokens) {
        if (isTemplateHole(token.raw) || !hasClassPrefix(token.raw) || (frozenRoots.size > 0 && frozenRoots.has(conflictRoot(token.utility)))) {
            continue;
        }
        const key = `${token.variants}|${token.important ? "1" : "0"}`;
        if (!groups.has(key)) {
            groups.set(key, []);
        }
        groups.get(key).push(token);
    }
    return groups;
}

function targetRawFor(group, utility) {
    return formatClass(group[0].variants, group[0].important, utility);
}

function rawsOf(entries) {
    return entries.map((entry) => entry.raw);
}

// ---------------------------------------------------------------------------
// Family merges (ml + mr -> mx, corners, four sides)
// ---------------------------------------------------------------------------

const FAMILY_MERGE_RULES = [
    { sources: ["x", "y"], target: "all", corners: false },
    { sources: ["l", "r"], target: "x", corners: false },
    { sources: ["t", "b"], target: "y", corners: false },
    { sources: ["tl", "tr"], target: "t", corners: true },
    { sources: ["tr", "br"], target: "r", corners: true },
    { sources: ["bl", "br"], target: "b", corners: true },
    { sources: ["tl", "bl"], target: "l", corners: true },
    { sources: ["t", "r", "b", "l"], target: "all", corners: false },
];

function getOrCreate(map, key, create) {
    if (!map.has(key)) {
        map.set(key, create());
    }
    return map.get(key);
}

// Cluster one group's tokens per shorthand family, keyed by negative sign and
// value. Also records, per family, every value seen for each body, because the
// merge-safety pre-filter needs the values the clusters deliberately keep apart.
function clusterByFamily(entries) {
    const { bodyIndex } = getShorthandFamilies();
    const familyClusters = new Map();
    const familyBodyValues = new Map();

    for (const entry of entries) {
        // getUtilityBodyCandidates also yields every ancestor prefix, longest
        // first, so `gap-x-2` matches body `gap-x` with the value "2" and then
        // body `gap` with the nonsense value "x-2". Only the first match
        // describes what the token is; recording the ancestors as values too
        // would make every axis merge look like a conflict.
        const describedIn = new Set();
        const candidates = [...getUtilityBodyCandidates(entry.utility)].sort((a, b) => b.length - a.length);
        for (const body of candidates) {
            const matches = bodyIndex.get(body);
            const matched = matches && matchUtilityToBody(entry.utility, body);
            if (!matched) {
                continue;
            }
            const clusterKey = `${matched.negative}|${matched.value}`;
            for (const { family, shorthand } of matches) {
                if (!describedIn.has(family)) {
                    describedIn.add(family);
                    const bodyValues = getOrCreate(familyBodyValues, family, () => new Map());
                    getOrCreate(bodyValues, body, () => new Set()).add(clusterKey);
                }
                if (shorthand === null) {
                    continue;
                }
                const clusters = getOrCreate(familyClusters, family, () => new Map());
                const cluster = getOrCreate(clusters, clusterKey, () => ({ ...matched, shorthands: new Map() }));
                if (!cluster.shorthands.has(shorthand)) {
                    cluster.shorthands.set(shorthand, entry);
                }
            }
        }
    }

    return { familyClusters, familyBodyValues };
}

function* planFamilyMerges(group, mergeSafety) {
    const { familyClusters, familyBodyValues } = clusterByFamily(group);
    const groupRaws = rawsOf(group);
    for (const [family, clusters] of familyClusters) {
        const bodyValues = familyBodyValues.get(family);
        for (const [clusterKey, { negative, value, shorthands }] of clusters) {
            for (const rule of FAMILY_MERGE_RULES) {
                const targetBody = family.shorthandToBody.get(rule.target);
                if (
                    !targetBody
                    || (rule.corners && !family.supportsCorners)
                    // The shorthand is already there: nothing to report or do.
                    || shorthands.has(rule.target)
                    || !rule.sources.every((side) => shorthands.has(side))
                ) {
                    continue;
                }
                const sources = rule.sources.map((side) => shorthands.get(side));
                const targetUtility = `${negative}${targetBody}${value ? `-${value}` : ""}`;
                const conflict = mergeHasValueConflict(bodyValues, family, rule.sources, rule.target, clusterKey);
                if (mergeIsRenderSafe(groupRaws, rawsOf(sources), targetRawFor(group, targetUtility), conflict, mergeSafety)) {
                    yield { sources, targetUtility };
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Merges only Tailwind's own collapse knows
// ---------------------------------------------------------------------------

// The table families each entry of one group belongs to (`ml-2` is in the
// margin family, `rounded-tl-md` in the radius family), keyed by entry.
function tableFamiliesByEntry(group) {
    const byEntry = new Map();
    for (const [family, clusters] of clusterByFamily(group).familyClusters) {
        for (const { shorthands } of clusters.values()) {
            for (const entry of shorthands.values()) {
                getOrCreate(byEntry, entry, () => new Set()).add(family);
            }
        }
    }
    return byEntry;
}

// WHY additive only: when the engine's answer replaced the table for a group,
// findings the engine does not make were lost (`rounded-t-xl ... rounded-l-xl`
// -> `rounded-xl`, `border-l border-r` -> `border-x`). So an engine merge is
// kept only if it touches no raw in `claimedRaws` (the table's findings) and
// its sources do not all sit in one table family, whose rules stay the table's
// call (the radius family has no t+b -> all step).
//
// The render-safety proof covers the rest of the class list, which the engine
// never saw (a sibling `mx-8` starts winning after `ml-2 mr-2` -> `mx-2`).
function planEngineCollapse(group, mergeSafety, claimedRaws, otherGroupRaws) {
    const merges = lookupEngineCollapse(group.map((entry) => entry.utility), mergeSafety);
    if (!merges || merges.length === 0) {
        return [];
    }
    const familiesByEntry = tableFamiliesByEntry(group);
    const tableOwns = (sources) => {
        const [first, ...rest] = sources.map((entry) => familiesByEntry.get(entry) ?? new Set());
        return [...first].some((family) => rest.every((families) => families.has(family)));
    };
    let groupRaws = rawsOf(group);
    const planned = [];
    for (const { target: targetUtility, sources: sourceUtilities } of merges) {
        const sources = sourceUtilities.map((utility) => group.find((entry) => entry.utility === utility));
        if (sources.some((entry) => !entry || claimedRaws.has(entry.raw)) || tableOwns(sources)) {
            continue;
        }
        const sourceRaws = rawsOf(sources);
        const targetRaw = targetRawFor(group, targetUtility);
        const consumed = new Set(sourceRaws);
        const hasSibling = groupRaws.some((raw) => !consumed.has(raw)) || otherGroupRaws.length > 0;
        if (!mergeIsRenderSafe(groupRaws, sourceRaws, targetRaw, hasSibling, mergeSafety, otherGroupRaws)) {
            continue;
        }
        planned.push({ sources, targetUtility });
        groupRaws = replaceMergedRaws(groupRaws, sourceRaws, targetRaw);
    }
    return planned;
}

function rawsOutsideGroup(groups, group) {
    return [...groups.values()].filter((other) => other !== group).flatMap(rawsOf);
}

// ---------------------------------------------------------------------------
// w + h -> size
// ---------------------------------------------------------------------------

const SIZE_MERGE_BODIES = ["w", "h", "size"];
// `inline-8`/`block-8` set the same box as w-/h- through its logical names.
// `inline-flex`, `block-*` display words are not sizes.
const LOGICAL_SIZE_UTILITY = /^(?:inline|block)-(?!flex$|block$|grid$|table$)/;

// Values that are valid for both w- and h- but have no size- equivalent, so a
// w-X h-X pair must never become size-X. `w-screen` is width:100vw and
// `h-screen` is height:100vh; Tailwind defines no `size-screen` at all, so the
// merge would drop both declarations. test/lib/size-merge.test.mjs walks every
// value the default theme gives both w- and h- and fails if this set is
// missing one, so a Tailwind upgrade that adds another cannot slip through.
const SIZE_MERGE_UNSUPPORTED_VALUES = new Set(["screen"]);

function* planSizeMerges(group, mergeSafety) {
    const byBody = new Map(SIZE_MERGE_BODIES.map((body) => [body, new Map()]));
    let hasLogicalSize = false;
    for (const entry of group) {
        hasLogicalSize ||= LOGICAL_SIZE_UTILITY.test(entry.utility);
        for (const body of SIZE_MERGE_BODIES) {
            const matched = matchUtilityToBody(entry.utility, body);
            if (matched && !matched.negative && matched.value && !byBody.get(body).has(matched.value)) {
                byBody.get(body).set(matched.value, entry);
            }
        }
    }

    const values = new Set([...byBody.values()].flatMap((entries) => [...entries.keys()]));
    for (const [value, width] of byBody.get("w")) {
        const height = byBody.get("h").get(value);
        if (!height || byBody.get("size").has(value) || SIZE_MERGE_UNSUPPORTED_VALUES.has(value)) {
            continue;
        }
        // A w-/h- pair only collapses without a proof when no other w-, h-, or
        // size- token carries a different value. `w-4 w-6 h-6` used to become
        // `w-4 size-6`, which silently changed the rendered width from 6 to 4
        // because Tailwind emits size- before w-.
        const conflict = values.size > 1 || hasLogicalSize;
        const sources = [width, height];
        const targetUtility = `size-${value}`;
        if (mergeIsRenderSafe(rawsOf(group), rawsOf(sources), targetRawFor(group, targetUtility), conflict, mergeSafety)) {
            yield { sources, targetUtility };
        }
    }
}

// ---------------------------------------------------------------------------
// Composite equivalences: fixed multi-utility sets that Tailwind ships a
// single named utility for. Unlike the family merges these have no value axis,
// so the whole rule is a literal source set and a literal target.
// ---------------------------------------------------------------------------

function compositeRule(target, sources, extraGuards = []) {
    return {
        target,
        sources,
        sourceSet: new Set(sources),
        // Any other utility sharing a leading segment with the target or a
        // source could set one of the same properties, which is the only way
        // collapsing the set can change what wins.
        guardedPrefixes: new Set([
            ...[target, ...sources].map((utility) => utility.split("-")[0]),
            ...extraGuards,
        ]),
    };
}

const COMPOSITE_EQUIVALENCE_RULES = [
    // line-clamp-* sets `overflow` too.
    compositeRule("truncate", ["overflow-hidden", "text-ellipsis", "whitespace-nowrap"], ["line"]),
    ...COMPLEX_EQUIVALENCES.placeContentOptions.map((option) =>
        compositeRule(`place-content-${option}`, [`content-${option}`, `justify-${option}`])),
    ...COMPLEX_EQUIVALENCES.placeItemsOptions.map((option) =>
        compositeRule(`place-items-${option}`, [`items-${option}`, `justify-items-${option}`])),
    ...COMPLEX_EQUIVALENCES.placeSelfOptions.map((option) =>
        compositeRule(`place-self-${option}`, [`self-${option}`, `justify-self-${option}`])),
];

function compositeHasConflict(utilities, rule) {
    return [...utilities].some((utility) =>
        !rule.sourceSet.has(utility)
        && utility !== rule.target
        && rule.guardedPrefixes.has(utility.split("-")[0]));
}

function* planCompositeMerges(group, mergeSafety) {
    const byUtility = new Map();
    for (const entry of group) {
        if (!byUtility.has(entry.utility)) {
            byUtility.set(entry.utility, entry);
        }
    }
    for (const rule of COMPOSITE_EQUIVALENCE_RULES) {
        if (byUtility.has(rule.target) || !rule.sources.every((source) => byUtility.has(source))) {
            continue;
        }
        const sources = rule.sources.map((source) => byUtility.get(source));
        const conflict = compositeHasConflict(byUtility.keys(), rule);
        if (mergeIsRenderSafe(rawsOf(group), rawsOf(sources), targetRawFor(group, rule.target), conflict, mergeSafety)) {
            yield { sources, targetUtility: rule.target };
        }
    }
}

// ---------------------------------------------------------------------------
// Audit side: report every planned merge
// ---------------------------------------------------------------------------

// A multi-token finding sits on its first source token, not on the start of
// the class string, and carries `endLine` when its tokens span lines. In a
// wrapped class list that is what lets changed-line gating see a pair added on
// line 3 of a string whose first line nobody touched.
function locateSources(sources, line, column) {
    let start = null;
    let endLine = line;
    for (const source of sources) {
        if (!Number.isInteger(source?.line)) {
            return { line, column, endLine: line };
        }
        if (!start || source.line < start.line || (source.line === start.line && source.column < start.column)) {
            start = source;
        }
        endLine = Math.max(endLine, source.line);
    }
    return start ? { line: start.line, column: start.column, endLine } : { line, column, endLine: line };
}

function emitSuggestion(found, filePath, line, column, sources, target) {
    const at = locateSources(sources, line, column);
    maybePushFinding(found, {
        filePath,
        line: at.line,
        column: at.column,
        ...(at.endLine > at.line ? { endLine: at.endLine } : {}),
        message: `Classnames '${rawsOf(sources).join(", ")}' could be replaced by the '${target}' shorthand!`,
    });
}

function detectFamilyShorthand(groups, filePath, line, column, found, mergeSafety = null) {
    for (const group of groups.values()) {
        const claimedRaws = new Set();
        for (const { sources, targetUtility } of planFamilyMerges(group, mergeSafety)) {
            emitSuggestion(found, filePath, line, column, sources, targetRawFor(group, targetUtility));
            for (const source of sources) {
                claimedRaws.add(source.raw);
            }
        }
        // Same precedence as the fix side: the table's findings stand, and the
        // engine only adds merges they leave out.
        for (const { sources, targetUtility } of planEngineCollapse(group, mergeSafety, claimedRaws, rawsOutsideGroup(groups, group))) {
            emitSuggestion(found, filePath, line, column, sources, targetRawFor(group, targetUtility));
        }
    }
}

function detectComplexEquivalences(groups, filePath, line, column, found, mergeSafety = null) {
    for (const group of groups.values()) {
        for (const plan of [planCompositeMerges, planSizeMerges]) {
            for (const { sources, targetUtility } of plan(group, mergeSafety)) {
                emitSuggestion(found, filePath, line, column, sources, targetRawFor(group, targetUtility));
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Fix side: apply planned merges until none is left
// ---------------------------------------------------------------------------

// `planGroup(group, groups)` returns merges with disjoint sources. They are
// applied to `tokens` in place, the target taking its earliest source's slot so
// unrelated utilities keep their relative order. Every merge removes at least
// one token, so the loop terminates.
function applyMergesUntilSettled(tokens, siblings, planGroup) {
    let changed = false;
    for (;;) {
        const entries = tokens.map((raw, index) => ({ ...parseFixToken(raw), raw, index }));
        const groups = groupMergeCandidates(entries, siblings);
        let merges = [];
        let mergedGroup = null;
        for (const group of groups.values()) {
            merges = planGroup(group, groups);
            if (merges.length > 0) {
                mergedGroup = group;
                break;
            }
        }
        if (!mergedGroup) {
            return changed;
        }
        const removed = [];
        for (const { sources, targetUtility } of merges) {
            const [first, ...rest] = sources.map((entry) => entry.index).sort((a, b) => a - b);
            tokens[first] = targetRawFor(mergedGroup, targetUtility);
            removed.push(...rest);
        }
        for (const index of removed.sort((a, b) => b - a)) {
            tokens.splice(index, 1);
        }
        changed = true;
    }
}

function firstMerge(merges) {
    const { value } = merges.next();
    return value ? [value] : [];
}

function mergeFixFamilyShorthand(tokens, mergeSafety = null, siblings = []) {
    return applyMergesUntilSettled(tokens, siblings, (group, groups) => {
        // The table first, one merge at a time; only once it has nothing left
        // in this group does the engine add the merges the table does not make,
        // all at once since their sources are disjoint.
        const fromTable = firstMerge(planFamilyMerges(group, mergeSafety));
        return fromTable.length > 0
            ? fromTable
            : planEngineCollapse(group, mergeSafety, new Set(), rawsOutsideGroup(groups, group));
    });
}

function mergeFixWidthHeight(tokens, mergeSafety = null, siblings = []) {
    return applyMergesUntilSettled(tokens, siblings, (group) => firstMerge(planSizeMerges(group, mergeSafety)));
}

function mergeFixCompositeEquivalences(tokens, mergeSafety = null, siblings = []) {
    return applyMergesUntilSettled(tokens, siblings, (group) => firstMerge(planCompositeMerges(group, mergeSafety)));
}

export {
    SIZE_MERGE_UNSUPPORTED_VALUES,
    detectComplexEquivalences,
    detectFamilyShorthand,
    groupMergeCandidates,
    maybePushFinding,
    mergeFixCompositeEquivalences,
    mergeFixFamilyShorthand,
    mergeFixWidthHeight,
    toRelative,
};
