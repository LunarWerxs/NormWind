// Source-position and bracket-scanning helpers shared by the
// extractors. Pure string work.

export function buildLineStarts(text) {
    const starts = [0];
    let idx = text.indexOf("\n");
    while (idx !== -1) {
        starts.push(idx + 1);
        idx = text.indexOf("\n", idx + 1);
    }
    return starts;
}

export function indexToLineCol(lineStarts, index) {
    let low = 0;
    let high = lineStarts.length - 1;

    while (low <= high) {
        const mid = (low + high) >> 1;
        if (lineStarts[mid] <= index) {
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }

    const lineIndex = Math.max(0, high);
    return {
        line: lineIndex + 1,
        column: index - lineStarts[lineIndex] + 1,
    };
}

// Skip a `${...}` interpolation body starting at the index of its opening
// `{`, respecting nested braces and quoted strings. Returns the index of the
// matching closing `}` (or `content.length` if unterminated).
function skipInterpolationBody(content, openIndex) {
    let depth = 0;
    let quote = null;
    let j = openIndex;
    for (; j < content.length; j += 1) {
        const ch = content[j];
        if (quote) {
            if (ch === "\\") {
                j += 1;
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
        } else if (ch === "{") {
            depth += 1;
        } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
                break;
            }
        }
    }
    return j;
}

// Split a template-literal body into its static text chunks around `${...}`
// interpolations, so an operator inside an interpolation cannot disqualify
// (or expose to rewriting) the static class tokens around it. Chunks that
// butt directly against an interpolation get their partial edge token
// trimmed: `h-${size}` must never surface a bare `h-` token.
export function splitTemplateStaticChunks(content) {
    const chunks = [];
    let chunkStart = 0;
    let i = 0;

    const pushChunk = (start, end, openEdge, closeEdge) => {
        let s = start;
        let e = end;
        if (openEdge && s < e && !/\s/.test(content[s])) {
            const ws = content.slice(s, e).search(/\s/);
            if (ws === -1) {
                return;
            }
            s += ws;
        }
        if (closeEdge && s < e && !/\s/.test(content[e - 1])) {
            const trimmed = content.slice(s, e).replace(/\S+$/, "");
            e = s + trimmed.length;
        }
        if (s < e) {
            chunks.push({ text: content.slice(s, e), offset: s });
        }
    };

    while (i < content.length) {
        if (content[i] === "\\") {
            i += 2;
            continue;
        }
        if (content[i] === "$" && content[i + 1] === "{") {
            pushChunk(chunkStart, i, chunkStart > 0, true);
            const j = skipInterpolationBody(content, i + 1);
            i = j + 1;
            chunkStart = i;
            continue;
        }
        i += 1;
    }

    pushChunk(chunkStart, content.length, chunkStart > 0, false);
    return chunks;
}

// A template tag inside a class attribute, masked out of the class list. The
// filler is a private-use character, which no class name contains, and keeps
// the text's length so every offset into it stays valid.
const TEMPLATE_HOLE = "\uE000";
const TEMPLATE_HOLE_RUN = /\uE000+/g;

export function isTemplateHole(token) {
    return token.includes(TEMPLATE_HOLE);
}

// Handlebars, Go and Jinja-style tags that open, close or switch a block, as
// opposed to printing a value: `{{#if}}`, `{{/if}}`, `{{- else -}}`, `{{ end }}`.
// `{{/* ... */}}` is a Go comment.
const BLOCK_TAG_BODY = /^[-~\s]*(?:[#^]|\/(?!\*)|(?:if|else|elif|end|endif|endfor|with|range|block|define|for|unless|each|switch|case|when)\b)/;

// The template tag starting at `i`, or null. `block` marks a tag that can make
// the text after it conditional; a tag this cannot read counts as one.
function readTemplateTag(value, i, singleBrace) {
    const closed = (closer, from, isBlock) => {
        const at = value.indexOf(closer, from);
        return at === -1
            ? { start: i, end: value.length, block: true }
            : { start: i, end: at + closer.length, block: isBlock(value.slice(from, at)) };
    };
    if (value.startsWith("${", i)) {
        return { start: i, end: Math.min(skipInterpolationBody(value, i + 1) + 1, value.length), block: false };
    }
    if (singleBrace && value[i] === "{") {
        const end = findBalancedBraceEnd(value, i);
        return { start: i, end: end === -1 ? value.length : end + 1, block: false };
    }
    if (value.startsWith("{{{", i)) {
        return closed("}}}", i + 3, (body) => BLOCK_TAG_BODY.test(body));
    }
    if (value.startsWith("{{", i)) {
        return closed("}}", i + 2, (body) => BLOCK_TAG_BODY.test(body));
    }
    if (value.startsWith("{%", i)) {
        return closed("%}", i + 2, () => true);
    }
    if (value.startsWith("{#", i) && value.includes("#}", i + 2)) {
        return closed("#}", i + 2, () => false);
    }
    if (value.startsWith("<%", i)) {
        return closed("%>", i + 2, (body) => !/^[=#]/.test(body));
    }
    if (value.startsWith("<?", i)) {
        return closed("?>", i + 2, (body) => !body.startsWith("="));
    }
    return null;
}

// Split a class attribute's text around the template tags in it. Returns null
// when there are none, else:
//   segments     [{ text, offset, tokens }]: the class lists. Text is only ever
//                split at a tag that can make it conditional, so two classes in
//                one segment always render together; printed values stay in it as
//                holes. `tokens` are its classes without the holes.
//   codeRanges   [{ start, end }]: the tags themselves.
//   gluedTokens  static text touching a tag (`h-` in `h-{{ size }}`): part of a
//                class nobody can name, but its property is still in play.
export function splitClassTemplate(value, { singleBrace = false } = {}) {
    if (!/[{<]/.test(value)) {
        return null;
    }
    const tags = [];
    for (let i = 0; i < value.length; ) {
        const tag = readTemplateTag(value, i, singleBrace);
        if (tag) {
            tags.push(tag);
        }
        i = tag ? tag.end : i + 1;
    }
    if (tags.length === 0) {
        return null;
    }

    const masked = value.split("");
    const gluedTokens = [];
    const maskRange = (start, end) => masked.fill(TEMPLATE_HOLE, start, end);
    tags.forEach((tag, index) => {
        const previousEnd = tags[index - 1]?.end ?? 0;
        const nextStart = tags[index + 1]?.start ?? value.length;
        const before = /\S*$/.exec(value.slice(previousEnd, tag.start))[0];
        const after = /^\S*/.exec(value.slice(tag.end, nextStart))[0];
        gluedTokens.push(...[before, after].filter(Boolean));
        maskRange(tag.start - before.length, tag.end + after.length);
    });
    const text = masked.join("");

    const segments = [];
    const pushSegment = (start, end) => {
        const segment = text.slice(start, end);
        const tokens = segment.split(/\s+/).filter((token) => token && !isTemplateHole(token));
        if (tokens.length > 0) {
            segments.push({ text: segment, offset: start, tokens });
        }
    };
    let segmentStart = 0;
    for (const tag of tags) {
        if (tag.block) {
            pushSegment(segmentStart, tag.start);
            segmentStart = tag.end;
        }
    }
    pushSegment(segmentStart, value.length);
    return { segments, codeRanges: tags.map(({ start, end }) => ({ start, end })), gluedTokens };
}

// Put the original template text back into a rewritten segment. Holes keep
// their order through a rewrite, so the nth one is the nth one. Returns null
// when the rewrite lost or added a hole, which must never reach a file.
export function restoreTemplateHoles(rewritten, segment, original) {
    const sources = [...segment.matchAll(TEMPLATE_HOLE_RUN)].map(
        (match) => original.slice(match.index, match.index + match[0].length),
    );
    let next = 0;
    const restored = rewritten.replace(TEMPLATE_HOLE_RUN, () => sources[next++] ?? "");
    return next === sources.length ? restored : null;
}

// Find the index of the `}` matching the `{` at openIndex, respecting quoted
// strings inside the expression. Returns -1 when unbalanced.
export function findBalancedBraceEnd(text, openIndex) {
    let depth = 0;
    let quote = null;
    for (let i = openIndex; i < text.length; i += 1) {
        const ch = text[i];
        if (quote) {
            if (ch === "\\") {
                i += 1;
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
            quote = ch;
            continue;
        }
        if (ch === "{") {
            depth += 1;
        } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
                return i;
            }
        }
    }
    return -1;
}

// The `>` that closes a tag. Quotes are skipped, and so is everything inside an
// unquoted `{...}` expression: Svelte and Astro write handlers as
// `onclick={() => go()}`, whose `=>` used to end the tag early, so every
// attribute after it (often `class`) was never scanned. Inside braces a
// backtick string is skipped too.
export function findMarkupTagEnd(sourceText, openIndex) {
    let quote = null;
    let braceDepth = 0;
    for (let i = openIndex + 1; i < sourceText.length; i += 1) {
        const ch = sourceText[i];
        if (quote) {
            if (ch === "\\" && braceDepth > 0) {
                i += 1;
            } else if (ch === quote) {
                quote = null;
            }
            continue;
        }
        if (ch === '"' || ch === "'" || (ch === "`" && braceDepth > 0)) {
            quote = ch;
        } else if (ch === "{") {
            braceDepth += 1;
        } else if (ch === "}") {
            braceDepth = Math.max(0, braceDepth - 1);
        } else if (ch === ">" && braceDepth === 0) {
            return i;
        }
    }
    return -1;
}

function skipWhitespace(sourceText, cursor, end) {
    let c = cursor;
    while (c < end && /\s/.test(sourceText[c])) {
        c += 1;
    }
    return c;
}

// Parse an attribute's `="value"` / `={expr}` / `=bare` right-hand side
// starting at the character right after `=` and any whitespace. Returns the
// cursor just past the consumed value, and the value itself (null for a
// `{...}` expression, matching the caller's prior inline behaviour).
function parseAttributeValue(sourceText, cursor, end) {
    const quote = sourceText[cursor];
    if (quote === '"' || quote === "'") {
        const valueStart = cursor + 1;
        let c = valueStart;
        while (c < end && sourceText[c] !== quote) {
            c += 1;
        }
        const value = sourceText.slice(valueStart, c);
        c += c < end ? 1 : 0;
        return { cursor: c, value };
    }
    if (sourceText[cursor] === "{") {
        const braceEnd = findBalancedBraceEnd(sourceText, cursor);
        const c = braceEnd !== -1 && braceEnd <= end ? braceEnd + 1 : end;
        return { cursor: c, value: null };
    }
    const valueStart = cursor;
    let c = valueStart;
    while (c < end && !/[\s>]/.test(sourceText[c])) {
        c += 1;
    }
    return { cursor: c, value: sourceText.slice(valueStart, c) };
}

// Parse one `name` or `name=value` attribute starting at `cursor`. Returns
// null when there is nothing left to parse (end of tag, or a bare `/`),
// signalling the caller to stop the attribute loop.
function parseOneAttribute(sourceText, cursor, end) {
    let c = skipWhitespace(sourceText, cursor, end);
    if (c >= end || sourceText[c] === "/") {
        return null;
    }

    const start = c;
    while (c < end && !/[\s=/>]/.test(sourceText[c])) {
        c += 1;
    }
    const attributeName = sourceText.slice(start, c);
    c = skipWhitespace(sourceText, c, end);

    let value = null;
    if (sourceText[c] === "=") {
        c += 1;
        c = skipWhitespace(sourceText, c, end);
        const parsed = parseAttributeValue(sourceText, c, end);
        c = parsed.cursor;
        value = parsed.value;
    }
    return { cursor: c, start, attributeName, value };
}

export function parseMarkupTag(sourceText, openIndex) {
    const end = findMarkupTagEnd(sourceText, openIndex);
    if (end === -1) {
        return null;
    }

    let cursor = skipWhitespace(sourceText, openIndex + 1, end);
    const closing = sourceText[cursor] === "/";
    if (closing) {
        cursor = skipWhitespace(sourceText, cursor + 1, end);
    }
    const nameStart = cursor;
    while (cursor < end && !/[\s/>]/.test(sourceText[cursor])) {
        cursor += 1;
    }
    const name = sourceText.slice(nameStart, cursor);
    if (!name || name.startsWith("!") || name.startsWith("?")) {
        return { end, closing, name: "", selfClosing: false, attributes: [] };
    }
    if (closing) {
        return {
            end,
            closing: true,
            name,
            selfClosing: false,
            attributes: [],
        };
    }

    const attributes = [];
    while (cursor < end) {
        const parsed = parseOneAttribute(sourceText, cursor, end);
        if (parsed === null) {
            break;
        }
        cursor = parsed.cursor;
        if (parsed.attributeName) {
            attributes.push({ name: parsed.attributeName, start: parsed.start, value: parsed.value });
        } else {
            cursor += 1;
        }
    }

    let slashCursor = end - 1;
    while (slashCursor > openIndex && /\s/.test(sourceText[slashCursor])) {
        slashCursor -= 1;
    }
    return {
        end,
        closing: false,
        name,
        selfClosing: sourceText[slashCursor] === "/",
        attributes,
    };
}

export function findRawElementClose(sourceText, tagName, fromIndex) {
    const closeRegex = new RegExp(`</${tagName}\\s*>`, "gi");
    closeRegex.lastIndex = fromIndex;
    const match = closeRegex.exec(sourceText);
    if (!match) {
        return null;
    }
    return { start: match.index, end: match.index + match[0].length };
}
