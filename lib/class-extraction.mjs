// ---------------------------------------------------------------------------
// Class-string extraction, shared by the audit and fix paths.
//
// Extraction is anchored to class-bearing attributes: `class`, `className`,
// `:class`, `v-bind:class` and Astro's `class:list` (quoted or brace values),
// plus quoted strings nested inside those values (ternaries, object bindings).
// Blanket scanning of every quoted string in the file (the pre-3.4 behavior) is
// gone: it rewrote unrelated code whose strings merely looked like utility
// lists (SQL fragments, title attributes, debug labels).
//
// Both paths sharing one extractor is a correctness contract: if the audit
// reports clean, the fixer must be a no-op on the same file.
//
// Each result is { value, index } plus, where they apply:
//   classAttribute  the value IS a class attribute's text, so a lone arbitrary
//                   value in it is as fixable as it is reportable;
//   siblings        classes the same attribute can add around this text (other
//                   template branches, strings inside an interpolation), which a
//                   merge must not depend on (lib/shorthand.mjs);
//   keyGroup        this string is an object key; the set holds every key of
//                   that object, and a rewrite must not produce one of them.
// ---------------------------------------------------------------------------

import path from "node:path";
import { findBalancedBraceEnd, splitClassTemplate, splitTemplateStaticChunks } from "./text.mjs";
import {
    analyzeClassSyntaxCached,
    collectQuotedTokens,
    extractNestedQuotedClassStrings,
    shouldExtractQuotedClassValue,
} from "./class-syntax.mjs";
import { MARKUP_EXTENSIONS } from "./scan-config.mjs";

// The lookbehind refuses a preceding [\w-] so attribute names that merely end
// in "class" (data-class, my-class, aria-class) never match.
const CLASS_ATTR_VALUE_REGEX = /(?<![\w-])(v-bind:class|className|:class|class:list|class)\s*=\s*(["'])([\s\S]*?)\2/g;
const CLASS_ATTR_BRACE_REGEX = /(?<![\w-])(?:className|class:list|class)\s*=\s*\{/g;
// Object-property form: `{ class: '...' }` / `{ className: "..." }` as used
// by createElement/hyperscript/render-function calls. Syntax analysis below
// limits these matches to props objects passed to known render functions.
const CLASS_OBJECT_KEY_REGEX = /(?<![\w-])(?:className|class)\s*:\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;

// Cheap pre-filter mirroring class-bearing attributes/properties and
// CLASS_STRING_FUNCTION_NAMES, so a non-UI JS/TS file (e.g. ES6 `class Foo {}`)
// skips parsing entirely.
const CLASS_ATTR_OR_PROP_HINT = /(?<![\w-])(?:v-bind:class|className|:class|class)\s*(?:=|:)/;
const CLASS_BUILDER_HINT = /\b(?:clsx|cva|cx|cn|tv|twMerge|twJoin|classNames|classnames)\b/;

// Vue's bound forms hold a JavaScript expression, never a class list.
const BOUND_CLASS_ATTRIBUTES = new Set([":class", "v-bind:class"]);

// One markup `class="..."` value. Its static text is a class list; whatever a
// template engine fills in is not, and text on either side of a conditional may
// never be present together.
function pushMarkupClassValue(value, startIndex, nestedKinds, { singleBrace, options, push }) {
    const template = splitClassTemplate(value, { singleBrace });
    if (!template) {
        push(value, startIndex, { classAttribute: true });
        return;
    }

    const staticTokens = template.segments.flatMap((segment) => segment.tokens);
    const quotedTokens = [];
    for (const code of template.codeRanges) {
        const source = value.slice(code.start, code.end);
        quotedTokens.push(...collectQuotedTokens(source, nestedKinds));
        for (const nested of extractNestedQuotedClassStrings(source, startIndex + code.start, options, nestedKinds)) {
            push(nested.value, nested.index, {
                siblings: [...staticTokens, ...template.gluedTokens],
                keyGroup: nested.keyGroup,
            });
        }
    }
    for (const segment of template.segments) {
        push(segment.text, startIndex + segment.offset, {
            classAttribute: true,
            siblings: [
                ...template.segments.filter((other) => other !== segment).flatMap((other) => other.tokens),
                ...template.gluedTokens,
                ...quotedTokens,
            ],
        });
    }
}

// Scan class="..."/class='...' attribute values.
function collectClassAttrValueMatches(sourceText, allowedAttributeStarts, { extension, options, push }) {
    CLASS_ATTR_VALUE_REGEX.lastIndex = 0;
    let match;
    while ((match = CLASS_ATTR_VALUE_REGEX.exec(sourceText)) !== null) {
        if (!allowedAttributeStarts.has(match.index)) {
            continue;
        }
        const [whole, name, quote, value] = match;
        // The value sits immediately before the closing quote, so compute its
        // start positionally, because indexOf would hit an earlier occurrence for
        // values like class="class".
        const startIndex = match.index + whole.length - 1 - value.length;
        const nestedKinds = quote === '"' ? ["'", "`"] : ['"', "`"];

        if (BOUND_CLASS_ATTRIBUTES.has(name)) {
            for (const nested of extractNestedQuotedClassStrings(value, startIndex, options, nestedKinds)) {
                push(nested.value, nested.index, { keyGroup: nested.keyGroup });
            }
        } else if (MARKUP_EXTENSIONS.has(extension)) {
            pushMarkupClassValue(value, startIndex, nestedKinds, {
                // Only Svelte interpolates `{expression}` inside a quoted attribute.
                singleBrace: extension === ".svelte",
                options,
                push,
            });
        } else {
            push(value, startIndex, { classAttribute: true });
        }
    }
}

// Scan class={ ... } brace-expression attribute values.
function collectClassAttrBraceMatches(sourceText, allowedAttributeStarts, { options, push }) {
    CLASS_ATTR_BRACE_REGEX.lastIndex = 0;
    let match;
    while ((match = CLASS_ATTR_BRACE_REGEX.exec(sourceText)) !== null) {
        if (!allowedAttributeStarts.has(match.index)) {
            continue;
        }
        const openIndex = match.index + match[0].length - 1;
        const closeIndex = findBalancedBraceEnd(sourceText, openIndex);
        if (closeIndex === -1) {
            continue;
        }

        const body = sourceText.slice(openIndex + 1, closeIndex);
        for (const nested of extractNestedQuotedClassStrings(body, openIndex + 1, options, ['"', "'", "`"])) {
            push(nested.value, nested.index, { keyGroup: nested.keyGroup });
        }
        CLASS_ATTR_BRACE_REGEX.lastIndex = closeIndex + 1;
    }
}

// Scan `class`/`className` object-property values.
function collectClassObjectKeyMatches(sourceText, allowedObjectPropertyStarts, { options, push }) {
    CLASS_OBJECT_KEY_REGEX.lastIndex = 0;
    let match;
    while ((match = CLASS_OBJECT_KEY_REGEX.exec(sourceText)) !== null) {
        if (!allowedObjectPropertyStarts.has(match.index)) {
            continue;
        }
        const value = match[2];
        const startIndex = match.index + match[0].length - 1 - value.length;

        if (match[1] === "`" && value.includes("${")) {
            for (const chunk of splitTemplateStaticChunks(value)) {
                if (shouldExtractQuotedClassValue(chunk.text, options)) {
                    push(chunk.text, startIndex + chunk.offset);
                }
            }
            continue;
        }

        if (shouldExtractQuotedClassValue(value, options)) {
            push(value, startIndex);
        }
    }
}

// Emit the class-string-builder spans analyzeClassSyntax already located.
function collectClassStringSpanMatches(sourceText, classStringSpans, { options, push }) {
    const keyGroups = new Map();
    for (const span of classStringSpans ?? []) {
        if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.end <= span.start) {
            continue;
        }
        const value = sourceText.slice(span.start, span.end);
        let keyGroup;
        if (span.keyOf !== undefined) {
            keyGroup = keyGroups.get(span.keyOf) ?? new Set();
            keyGroups.set(span.keyOf, keyGroup);
            keyGroup.add(value);
        }
        if (shouldExtractQuotedClassValue(value, options)) {
            push(value, span.start, { keyGroup });
        }
    }
}

function extractClassLikeStrings(
    sourceText,
    { allowSingleTokenCanonical = false, filePath = null } = {},
) {
    // A class-string builder call (clsx/cva/tv/cn) does not have to contain the
    // substring "class", so the cheap bail-out has to look for those too.
    if (!CLASS_ATTR_OR_PROP_HINT.test(sourceText) && !CLASS_BUILDER_HINT.test(sourceText)) {
        return [];
    }
    const {
        allowedAttributeStarts,
        allowedObjectPropertyStarts,
        classStringSpans,
    } = analyzeClassSyntaxCached(sourceText, filePath);
    const results = [];
    const seen = new Set();
    const push = (value, index, { classAttribute, siblings, keyGroup } = {}) => {
        const key = `${index}:${value.length}`;
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        results.push({
            value,
            index,
            ...(classAttribute ? { classAttribute } : {}),
            ...(siblings?.length > 0 ? { siblings } : {}),
            ...(keyGroup ? { keyGroup } : {}),
        });
    };
    const context = {
        extension: path.extname(String(filePath ?? "")).toLowerCase(),
        options: { allowSingleTokenCanonical },
        push,
    };

    collectClassAttrValueMatches(sourceText, allowedAttributeStarts, context);
    collectClassAttrBraceMatches(sourceText, allowedAttributeStarts, context);
    collectClassObjectKeyMatches(sourceText, allowedObjectPropertyStarts, context);
    collectClassStringSpanMatches(sourceText, classStringSpans, context);

    results.sort((a, b) => a.index - b.index);
    return results;
}

export { extractClassLikeStrings };
