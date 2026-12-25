// The shorthand family table.
//
// A "family" is one shorthand target plus the longhands it can absorb
// (`ml`/`mr` into `mx`, the four `rounded-*` corners into `rounded`). Audit,
// merge and fix all read this one table and its body index, so a family can
// never mean two different things in two places.
//
// `members` maps a side to the utility body that sets it. `guards` are bodies
// that set some of the same sides but are never merged: the logical start/end
// utilities, which name a physical side only once the text direction is known.
// They matter because they can start or stop winning after a merge
// (`ms-8 ml-2 mr-2` -> `ms-8 mx-2`), so their presence sends a merge to the
// render-safety proof (lib/merge-safety.mjs mergeHasValueConflict).
//
// The members come from eslint-plugin-tailwindcss's group table; see
// THIRD-PARTY-NOTICES.md.

const COMPLEX_EQUIVALENCES = {
    placeContentOptions: [
        "center",
        "start",
        "end",
        "between",
        "around",
        "evenly",
        "baseline",
        "stretch",
    ],
    placeItemsOptions: ["start", "end", "center", "stretch"],
    placeSelfOptions: ["auto", "start", "end", "center", "stretch"],
};

const AXES = { x: "-x", y: "-y" };
const LOGICAL_CORNERS = { s: "-s", e: "-e", ss: "-ss", se: "-se", ee: "-ee", es: "-es" };

function suffixed(root, suffixes) {
    return Object.fromEntries(Object.entries(suffixes).map(([side, suffix]) => [side, `${root}${suffix}`]));
}

function boxMembers(root, dash = "") {
    const members = { all: root };
    for (const side of ["y", "x", "t", "r", "b", "l"]) {
        members[side] = `${root}${dash}${side}`;
    }
    return members;
}

function boxGuards(root, dash = "") {
    return { s: `${root}${dash}s`, e: `${root}${dash}e`, bs: `${root}${dash}bs`, be: `${root}${dash}be` };
}

const FAMILY_TABLE = [
    { name: "overflow", members: { all: "overflow", ...suffixed("overflow", AXES) } },
    { name: "overscroll", members: { all: "overscroll", ...suffixed("overscroll", AXES) } },
    {
        name: "position",
        members: { all: "inset", y: "inset-y", x: "inset-x", t: "top", r: "right", b: "bottom", l: "left" },
        guards: { ...boxGuards("inset", "-"), start: "start", end: "end" },
    },
    { name: "gap", members: { all: "gap", ...suffixed("gap", AXES) } },
    { name: "padding", members: boxMembers("p"), guards: boxGuards("p") },
    { name: "margin", members: boxMembers("m"), guards: boxGuards("m") },
    {
        name: "border radius",
        members: {
            all: "rounded",
            ...suffixed("rounded", { t: "-t", r: "-r", b: "-b", l: "-l", tl: "-tl", tr: "-tr", br: "-br", bl: "-bl" }),
        },
        guards: suffixed("rounded", LOGICAL_CORNERS),
    },
    { name: "border width", members: boxMembers("border", "-"), guards: boxGuards("border", "-") },
    { name: "border color", members: boxMembers("border", "-"), guards: boxGuards("border", "-") },
    { name: "border spacing", members: { all: "border-spacing", ...suffixed("border-spacing", AXES) } },
    { name: "scale", members: { all: "scale", y: "scale-y", x: "scale-x" } },
];

// What each side name covers. Start/end cover both physical sides they can
// resolve to, so the answer holds for either text direction.
const BOX_COVERAGE = {
    all: ["t", "r", "b", "l"],
    x: ["l", "r"],
    y: ["t", "b"],
    t: ["t"],
    r: ["r"],
    b: ["b"],
    l: ["l"],
    s: ["l", "r"],
    e: ["l", "r"],
    start: ["l", "r"],
    end: ["l", "r"],
    bs: ["t"],
    be: ["b"],
};
const CORNER_COVERAGE = {
    all: ["tl", "tr", "br", "bl"],
    t: ["tl", "tr"],
    r: ["tr", "br"],
    b: ["br", "bl"],
    l: ["tl", "bl"],
    tl: ["tl"],
    tr: ["tr"],
    br: ["br"],
    bl: ["bl"],
    s: ["tl", "tr", "br", "bl"],
    e: ["tl", "tr", "br", "bl"],
    ss: ["tl", "tr"],
    se: ["tl", "tr"],
    ee: ["br", "bl"],
    es: ["br", "bl"],
};

function buildFamily({ name, members, guards = {} }) {
    const supportsCorners = "tl" in members;
    const coverage = supportsCorners ? CORNER_COVERAGE : BOX_COVERAGE;
    const covered = (side) => new Set(coverage[side]);
    return {
        name,
        shorthandToBody: new Map(Object.entries(members)),
        supportsCorners,
        coverageByBody: new Map(
            Object.entries({ ...members, ...guards }).map(([side, body]) => [body, covered(side)]),
        ),
        guardBodies: Object.values(guards),
    };
}

function buildFamilyBodyIndex(families) {
    const index = new Map();
    const add = (body, entry) => {
        if (!index.has(body)) {
            index.set(body, []);
        }
        index.get(body).push(entry);
    };
    for (const family of families) {
        for (const [shorthand, body] of family.shorthandToBody) {
            add(body, { family, shorthand });
        }
        for (const body of family.guardBodies) {
            add(body, { family, shorthand: null });
        }
    }
    return index;
}

const FAMILIES = FAMILY_TABLE.map(buildFamily);
const FAMILY_BODY_INDEX = buildFamilyBodyIndex(FAMILIES);

function getShorthandFamilies() {
    return { families: FAMILIES, bodyIndex: FAMILY_BODY_INDEX };
}

export { COMPLEX_EQUIVALENCES, getShorthandFamilies };

// Utilities whose declarations can overlap although their first name segments
// differ. Everything else overlaps only within its own first segment.
const CONFLICT_ROOTS = new Map(Object.entries({
    margin: ["m", "mx", "my", "mt", "mr", "mb", "ml", "ms", "me", "mbs", "mbe"],
    padding: ["p", "px", "py", "pt", "pr", "pb", "pl", "ps", "pe", "pbs", "pbe"],
    position: ["inset", "top", "right", "bottom", "left", "start", "end"],
    size: ["w", "h", "size", "inline", "block"],
    text: ["text", "leading", "truncate", "overflow", "whitespace", "line"],
    place: ["place", "content", "items", "self", "justify"],
}).flatMap(([root, segments]) => segments.map((segment) => [segment, root])));

export function conflictRoot(utility) {
    const segment = utility.replace(/^-/, "").split("-", 1)[0];
    return CONFLICT_ROOTS.get(segment) ?? segment;
}
