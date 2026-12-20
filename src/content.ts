import { cardToFallbackText, extractCard } from "@chat-adapter/shared";
import type { SendTextContent } from "@photon-ai/api/2026-07-01";
import type { AdapterPostableMessage, Attachment, Root } from "chat";
import { parseMarkdown, stringifyMarkdown } from "chat";

import type { PhotonContent } from "./types";

export interface ContentParts {
  attachmentIds: string[];
  /** Whether `text` is Markdown rather than plain text. */
  markdown: boolean;
  text: string;
}

/** Reads the text and attachments a Chat SDK message can carry out of Photon content. */
export function readContent(content: PhotonContent): ContentParts {
  switch (content.type) {
    case "text": {
      return { ...readText(content), attachmentIds: [] };
    }
    case "attachment":
    case "voice": {
      const caption = (content.metadata as { caption?: TextFields })?.caption;
      return {
        ...readText(caption ?? {}),
        attachmentIds: [content.attachmentId as string],
      };
    }
    case "group": {
      const parts = (content.parts as PhotonContent[]).map(readContent);
      return {
        text: parts
          .map((part) => part.text)
          .filter(Boolean)
          .join("\n"),
        markdown: parts.some((part) => part.markdown),
        attachmentIds: parts.flatMap((part) => part.attachmentIds),
      };
    }
    default: {
      return { text: "", markdown: false, attachmentIds: [] };
    }
  }
}

type TextFields = Record<string, unknown>;

// iMessage text with a mention, an effect or underline arrives as XML; the Chat SDK gets its plain text.
function readText({ format, text = "" }: TextFields) {
  return format === "xml"
    ? { text: fromXml(text as string), markdown: false }
    : { text: text as string, markdown: format === "markdown" };
}

const XML_TAG = /<(?:[^"'>]|"[^"]*"|'[^']*')*>/gu;
const XML_ENTITY =
  /&(?:#(?<code>x[\dA-Fa-f]+|\d+)|(?<name>amp|apos|gt|lt|quot));/gu;
const XML_NAMED: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
};

function fromXml(xml: string): string {
  return xml
    .replaceAll(XML_TAG, "")
    .replaceAll(XML_ENTITY, (entity, code?: string, name?: string) => {
      if (name) {
        return XML_NAMED[name] as string;
      }
      const point = Number(`0${code}`);
      return point <= 0x10_ff_ff ? String.fromCodePoint(point) : entity;
    });
}

/** Turns a Chat SDK message into Photon text content, or nothing when it has no text. */
export function toTextContent(
  message: AdapterPostableMessage
): SendTextContent | undefined {
  const card = extractCard(message);
  if (card) {
    return plainText(cardToFallbackText(card));
  }
  if (typeof message === "string") {
    return plainText(message);
  }
  if ("raw" in message) {
    return plainText(message.raw);
  }
  if ("markdown" in message) {
    return markdownText(parseMarkdown(message.markdown));
  }
  if ("ast" in message) {
    return markdownText(message.ast);
  }
}

export function attachmentType(mimeType?: string): Attachment["type"] {
  const kind = mimeType?.split("/")[0];
  return kind === "image" || kind === "video" || kind === "audio"
    ? kind
    : "file";
}

function plainText(text: string): SendTextContent | undefined {
  return text.trim() ? { type: "text", format: "plain", text } : undefined;
}

function markdownText(ast: Root): SendTextContent | undefined {
  const text = stringifyMarkdown(withoutHtml(ast)).trim();
  return text ? { type: "text", format: "markdown", text } : undefined;
}

interface AstNode {
  children?: AstNode[];
  type: string;
}

// Photon rejects raw HTML in Markdown (INVALID_CONTENT), and model output often has some.
function withoutHtml<T extends AstNode>(node: T): T {
  return node.children
    ? {
        ...node,
        children: node.children
          .filter((child) => child.type !== "html")
          .map(withoutHtml),
      }
    : node;
}
