import type {
  RichTextBlock,
  RichTextBlockElement,
  RichTextElement,
  RichTextText,
} from "@slack/web-api";

export type Content = { block: RichTextBlock; text: string };
export const MAX_TEXT = 12_000;
export const MAX_BLOCK_TEXT = 2800;
export const MAX_CONTENT_BYTES = 48 * 1024;

const HIDDEN =
  /(\p{RGI_Emoji})|[\u2800\p{Default_Ignorable_Code_Point}[^\p{L}\p{M}\p{N}\p{P}\p{S} \t\n]]/gv;
export const revealHidden = (text: string) =>
  text
    .replaceAll("\u200B", "")
    .replace(
      HIDDEN,
      (match, emoji?: string) =>
        emoji ?? `[U+${match.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}]`,
    );

const invalid = (): never => {
  throw new Error("invalid or unsupported rich-text content");
};
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function string(value: unknown): string {
  if (typeof value !== "string") return invalid();
  return value;
}
function array(value: unknown): unknown[] {
  if (!Array.isArray(value) || !value.length) return invalid();
  return value;
}
function boundedJSON(value: unknown): void {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return invalid();
  }
  if (!json || Buffer.byteLength(json, "utf8") > MAX_CONTENT_BYTES) {
    throw new Error("Content JSON must not exceed 48KB");
  }
}
function safeURL(value: string): boolean {
  // oxlint-disable-next-line no-control-regex
  if (/[\s\x00-\x1f\x7f<>\\]/u.test(value)) return false;
  if (!/^(?:https?:\/\/|mailto:)/i.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "mailto:"
      ? Boolean(url.pathname)
      : Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}
function style(value: unknown): RichTextText["style"] {
  if (value === undefined) return undefined;
  const source = object(value);
  const result: NonNullable<RichTextText["style"]> = {};
  for (const key of ["bold", "italic", "strike", "code", "underline"] as const) {
    if (source[key] !== undefined) {
      if (typeof source[key] !== "boolean") return invalid();
      result[key] = source[key];
    }
  }
  return Object.keys(result).length ? result : undefined;
}
function id(value: unknown, prefix: string): string {
  const result = string(value);
  if (!new RegExp(`^[${prefix}][A-Z0-9]+$`).test(result)) return invalid();
  return result;
}
function inline(value: unknown): RichTextElement | null {
  const node = object(value);
  const formatting = style(node.style);
  const styled = formatting ? { style: formatting } : {};
  switch (node.type) {
    case "text": {
      const text = revealHidden(string(node.text));
      return text ? { type: "text", text, ...styled } : null;
    }
    case "link": {
      const url = string(node.url);
      const text =
        node.text === undefined ? undefined : revealHidden(string(node.text)) || undefined;
      const revealedURL = revealHidden(url);
      if (!safeURL(url)) {
        const fallback = text ?? revealedURL;
        return fallback ? { type: "text", text: fallback, ...styled } : null;
      }
      if (revealedURL !== url)
        return {
          type: "text",
          text: text === undefined ? revealedURL : `${text} (${revealedURL})`,
          ...styled,
        };
      return { type: "link", url, ...(text === undefined ? {} : { text }), ...styled };
    }
    case "message_mention": {
      const channel = id(node.channel_id, "CG");
      const timestamp = string(node.message_ts);
      if (!/^\d+\.\d{6}$/.test(timestamp)) return invalid();
      const thread = node.thread_ts === undefined ? undefined : string(node.thread_ts);
      if (thread !== undefined && !/^\d+\.\d{6}$/.test(thread)) return invalid();
      const url =
        node.url === undefined
          ? `https://app.slack.com/archives/${channel}/p${timestamp.replace(".", "")}${thread === undefined ? "" : `?thread_ts=${thread}&cid=${channel}`}`
          : string(node.url);
      return inline({ type: "link", url, text: node.text, style: formatting });
    }
    case "emoji": {
      const name = string(node.name);
      if (!/^[a-zA-Z0-9_+-]+$/.test(name)) return invalid();
      const unicode = node.unicode === undefined ? undefined : string(node.unicode);
      if (unicode !== undefined && !/^[0-9a-f]{1,6}(?:-[0-9a-f]{1,6})*$/i.test(unicode))
        return invalid();
      if (
        unicode !== undefined &&
        unicode.split("-").some((part) => {
          const point = parseInt(part, 16);
          return (
            point > 0x10ffff ||
            (point >= 0xd800 && point <= 0xdfff) ||
            point < 0x20 ||
            point === 0x7f
          );
        })
      )
        return invalid();
      if (unicode !== undefined) {
        const decoded = String.fromCodePoint(
          ...unicode.split("-").map((part) => parseInt(part, 16)),
        );
        const revealed = revealHidden(decoded);
        if (revealed !== decoded)
          return revealed ? { type: "text", text: revealed, ...styled } : null;
      }
      return { type: "emoji", name, ...(unicode === undefined ? {} : { unicode }), ...styled };
    }
    case "channel":
      return { type: "channel", channel_id: id(node.channel_id, "CG"), ...styled };
    case "user":
      return { type: "text", text: `@${id(node.user_id, "UW")}`, ...styled };
    case "usergroup":
      return { type: "text", text: `@${id(node.usergroup_id, "S")}`, ...styled };
    case "broadcast": {
      if (!["here", "channel", "everyone"].includes(string(node.range))) return invalid();
      return { type: "text", text: `@${node.range}`, ...styled };
    }
    default:
      return invalid();
  }
}
function border(node: Record<string, unknown>): { border?: 0 | 1 } {
  if (node.border === undefined) return {};
  if (node.border !== 0 && node.border !== 1) return invalid();
  return { border: node.border };
}
function inlinesOf(value: unknown): RichTextElement[] {
  return array(value)
    .map(inline)
    .filter((element): element is RichTextElement => element !== null);
}
function section(value: unknown): RichTextBlockElement | null {
  const node = object(value);
  switch (node.type) {
    case "rich_text_section": {
      const elements = inlinesOf(node.elements);
      return elements.length ? { type: "rich_text_section", elements } : null;
    }
    case "rich_text_quote": {
      const b = border(node);
      const elements = inlinesOf(node.elements);
      return elements.length ? { type: "rich_text_quote", elements, ...b } : null;
    }
    case "rich_text_preformatted": {
      const b = border(node);
      const elements = inlinesOf(node.elements);
      if (
        !elements.every(
          (element): element is Extract<RichTextElement, { type: "text" | "link" }> =>
            element.type === "text" || element.type === "link",
        )
      )
        return invalid();
      return elements.length ? { type: "rich_text_preformatted", elements, ...b } : null;
    }
    case "rich_text_list": {
      if (node.style !== "bullet" && node.style !== "ordered") return invalid();
      const b = border(node);
      if (
        node.indent !== undefined &&
        (!Number.isInteger(node.indent) || Number(node.indent) < 0 || Number(node.indent) > 8)
      )
        return invalid();
      if (
        node.offset !== undefined &&
        (!Number.isSafeInteger(node.offset) || Number(node.offset) < 0)
      )
        return invalid();
      const elements = array(node.elements)
        .map((value) => {
          if (object(value).type !== "rich_text_section") return invalid();
          const result = section(value);
          if (result && result.type !== "rich_text_section") return invalid();
          return result;
        })
        .filter(
          (item): item is Extract<RichTextBlockElement, { type: "rich_text_section" }> =>
            item !== null,
        );
      return elements.length
        ? {
            type: "rich_text_list",
            style: node.style,
            elements,
            ...b,
            ...(node.indent === undefined ? {} : { indent: Number(node.indent) }),
            ...(node.offset === undefined ? {} : { offset: Number(node.offset) }),
          }
        : null;
    }
    default:
      return invalid();
  }
}
function inlineText(element: RichTextElement): string {
  switch (element.type) {
    case "text":
      return element.text;
    case "link":
      return element.text ?? element.url;
    case "emoji":
      return element.unicode
        ? String.fromCodePoint(...element.unicode.split("-").map((part) => parseInt(part, 16)))
        : `:${element.name}:`;
    case "channel":
      return `#${element.channel_id}`;
    default:
      return invalid();
  }
}
function visible(element: RichTextBlockElement): string {
  if (element.type === "rich_text_list") {
    const offset = (element as typeof element & { offset?: number }).offset ?? 0;
    return element.elements
      .map(
        (item, index) =>
          `${"  ".repeat(element.indent ?? 0)}${element.style === "bullet" ? "•" : `${offset + index + 1}.`} ${visible(item)}`,
      )
      .join("\n");
  }
  return element.elements.map(inlineText).join("");
}

export function contentFromBlocks(value: unknown): Content {
  boundedJSON(value);
  const blocks = Array.isArray(value) ? array(value) : [value];
  const elements = blocks
    .flatMap((value) => {
      const block = object(value);
      if (block.type !== "rich_text") return invalid();
      return array(block.elements).map(section);
    })
    .filter((element): element is RichTextBlockElement => element !== null);
  const block: RichTextBlock = { type: "rich_text", elements };
  const text = elements.map(visible).join("\n");
  if (!text.trim() || text.length > MAX_TEXT)
    throw new Error(`Content must contain 1–${MAX_TEXT} visible characters`);
  boundedJSON(block);
  return { block, text };
}

type Style = NonNullable<RichTextText["style"]>;
const MARKS = { "*": "bold", _: "italic", "~": "strike", "`": "code" } as const;
const word = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}]/u.test(char);
const space = (char: string | undefined) => char === undefined || /\s/u.test(char);

function closing(text: string, mark: string, from: number): number {
  for (let index = from; index < text.length; index++) {
    if (text[index] === "\n") return -1;
    if (
      text.startsWith(mark, index) &&
      !space(text[index - 1]) &&
      !word(text[index + mark.length]) &&
      text[index + mark.length] !== mark[0]
    )
      return index;
  }
  return -1;
}

function markdownText(text: string, style?: Style): RichTextText[] {
  const result: RichTextText[] = [];
  const append = (value: string, format = style) => {
    const last = result.at(-1);
    if (last && JSON.stringify(last.style) === JSON.stringify(format)) last.text += value;
    else if (value)
      result.push({ type: "text", text: value, ...(format ? { style: format } : {}) });
  };
  let cursor = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (!(char in MARKS) || word(text[index - 1]) || text[index - 1] === char) continue;
    const mark = char !== "`" && text[index + 1] === char ? char.repeat(2) : char;
    const start = index + mark.length;
    if (space(text[start]) || text[start] === char) continue;
    const end = closing(text, mark, start + 1);
    if (end < 0) continue;
    append(text.slice(cursor, index));
    const format: Style = { ...style, [MARKS[char as keyof typeof MARKS]]: true };
    const inner = text.slice(start, end);
    if (char === "`") append(inner, format);
    else for (const element of markdownText(inner, format)) append(element.text, element.style);
    index = end + mark.length - 1;
    cursor = end + mark.length;
  }
  append(text.slice(cursor));
  return result;
}

function markdownSection(element: RichTextBlockElement): RichTextBlockElement {
  switch (element.type) {
    case "rich_text_preformatted":
      return element;
    case "rich_text_list":
      return {
        ...element,
        elements: element.elements.map((item) => markdownSection(item) as typeof item),
      };
    default:
      return {
        ...element,
        elements: element.elements.flatMap((inline) =>
          inline.type === "text" && !inline.style?.code
            ? markdownText(inline.text, inline.style)
            : [inline],
        ),
      } as RichTextBlockElement;
  }
}

// Applies Slack mrkdwn-style inline formatting (*bold*, _italic_, ~strike~, `code`) typed as literal text.
export function contentFromMarkdown(value: unknown): Content {
  const { block } = contentFromBlocks(value);
  return contentFromBlocks({ ...block, elements: block.elements.map(markdownSection) });
}

const decode = (text: string) =>
  text.replace(
    /&(?:amp|lt|gt);/g,
    (entity) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">" })[entity]!,
  );

export function contentFromText(text: string): Content {
  string(text);
  boundedJSON(text);
  const elements: RichTextElement[] = [];
  const append = (value: string) => {
    if (!value) return;
    const last = elements.at(-1);
    if (last?.type === "text") last.text += value;
    else elements.push({ type: "text", text: value });
  };
  const tokens = /<([^<>]+)>|:([a-zA-Z0-9_+-]+):|(?:https?:\/\/|mailto:)[^\s<>]+/g;
  let cursor = 0;
  for (const match of text.matchAll(tokens)) {
    append(decode(text.slice(cursor, match.index)));
    const raw = match[0];
    if (match[1] !== undefined) {
      const [target = "", ...labelParts] = match[1].split("|");
      const label = labelParts.length ? decode(labelParts.join("|")) : undefined;
      const url = decode(target);
      if (safeURL(url))
        elements.push({ type: "link", url, ...(label === undefined ? {} : { text: label }) });
      else if (/^#C[A-Z0-9]+$/.test(target))
        elements.push({ type: "channel", channel_id: target.slice(1) });
      else if (/^@[UW][A-Z0-9]+$/.test(target)) append(target);
      else if (/^!(here|channel|everyone)$/.test(target)) append(`@${target.slice(1)}`);
      else if (/^!subteam\^S[A-Z0-9]+$/.test(target)) append(`@${target.slice(9)}`);
      else append(decode(raw));
    } else if (match[2] !== undefined) elements.push({ type: "emoji", name: match[2] });
    else {
      const url = decode(raw.replace(/[.,!?;:)]+$/, ""));
      if (safeURL(url)) {
        elements.push({ type: "link", url });
        append(raw.slice(raw.replace(/[.,!?;:)]+$/, "").length));
      } else append(decode(raw));
    }
    cursor = match.index + raw.length;
  }
  append(decode(text.slice(cursor)));
  return contentFromMarkdown({
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements }],
  });
}

export function inputContent(state: unknown): Content {
  const input = object(state);
  if (input.rich_text_value !== undefined && input.rich_text_value !== null)
    return contentFromMarkdown(input.rich_text_value);
  return contentFromText(string(input.value));
}

export function storedContent(text: string, block: unknown): Content {
  return block == null ? contentFromText(text) : contentFromBlocks(block);
}

function splitInlines(elements: RichTextElement[], limit: number): RichTextElement[][] {
  const chunks: RichTextElement[][] = [[]];
  let length = 0;
  for (const element of elements) {
    let remaining = inlineText(element);
    if (element.type !== "text" && element.type !== "link") {
      if (remaining.length > limit) return invalid();
      if (length + remaining.length > limit) {
        chunks.push([]);
        length = 0;
      }
      chunks.at(-1)!.push(element);
      length += remaining.length;
      continue;
    }
    do {
      if (length === limit) {
        chunks.push([]);
        length = 0;
      }
      let end = Math.min(remaining.length, limit - length);
      if (
        end < remaining.length &&
        /[\uD800-\uDBFF]/u.test(remaining[end - 1] ?? "") &&
        /[\uDC00-\uDFFF]/u.test(remaining[end] ?? "")
      )
        end--;
      if (!end && remaining.length) {
        chunks.push([]);
        length = 0;
        continue;
      }
      chunks.at(-1)!.push({ ...element, text: remaining.slice(0, end) });
      length += end;
      remaining = remaining.slice(end);
    } while (remaining.length);
  }
  return chunks;
}

function splitElement(element: RichTextBlockElement): RichTextBlockElement[] {
  if (visible(element).length <= MAX_BLOCK_TEXT) return [element];
  if (element.type === "rich_text_list") {
    const offset = (element as typeof element & { offset?: number }).offset ?? 0;
    return element.elements.flatMap((item, index) => {
      const marker = `${"  ".repeat(element.indent ?? 0)}${element.style === "bullet" ? "•" : `${offset + index + 1}.`} `;
      return splitInlines(item.elements, MAX_BLOCK_TEXT - marker.length).map((elements) => ({
        ...element,
        ...(element.style === "ordered" ? { offset: offset + index } : {}),
        elements: [{ ...item, elements }],
      }));
    });
  }
  return splitInlines(element.elements, MAX_BLOCK_TEXT)
    .map((elements) =>
      section({
        ...element,
        elements,
      }),
    )
    .filter((item): item is RichTextBlockElement => item !== null);
}

export function contentBlocks(
  content: Content,
  heading?: string,
  inlineHeading = false,
): RichTextBlock[] {
  const { block } = contentFromBlocks(content.block);
  if (heading !== undefined) {
    if (typeof heading !== "string" || !heading.trim() || heading.length > MAX_BLOCK_TEXT)
      return invalid();
    const prefix: RichTextElement[] = [{ type: "text", text: heading, style: { bold: true } }];
    if (inlineHeading) prefix.push({ type: "text", text: ": " });
    const first = block.elements[0];
    if (inlineHeading && first?.type === "rich_text_section") first.elements.unshift(...prefix);
    else block.elements.unshift({ type: "rich_text_section", elements: prefix });
  }
  boundedJSON(block);
  const blocks: RichTextBlock[] = [];
  let length = 0;
  for (const element of block.elements.flatMap(splitElement)) {
    const size = visible(element).length;
    if (!blocks.length || length + 1 + size > MAX_BLOCK_TEXT) {
      blocks.push({ type: "rich_text", elements: [] });
      length = 0;
    }
    const current = blocks.at(-1)!;
    length += (current.elements.length ? 1 : 0) + size;
    current.elements.push(element);
  }
  return blocks;
}
