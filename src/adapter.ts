import {
  AdapterError,
  extractFiles,
  ValidationError,
} from "@chat-adapter/shared";
import {
  ApiVersionError,
  EventDecodeError,
  WebhookVerificationError,
} from "@photon-ai/api";
import type {
  Adapter,
  AdapterPostableMessage,
  Attachment,
  ChatInstance,
  EmojiValue,
  FetchOptions,
  FetchResult,
  FormattedContent,
  Logger,
  Message,
  RawMessage,
  StreamChunk,
  ThreadInfo,
  WebhookOptions,
} from "chat";
import {
  defaultEmojiResolver,
  NotImplementedError,
  stringifyMarkdown,
} from "chat";

import { PhotonClient } from "./client";
import { DEDUPE_TTL_MS, NAME } from "./constants";
import { readContent, toTextContent } from "./content";
import { listenForEvents } from "./gateway";
import {
  buildChatMessage,
  toAttachment,
  toAuthor,
  toChatMessage,
} from "./message";
import { API_VERSION, parseWebhook } from "./sdk";
import type { SendContent } from "./sdk";
import { traceInbound, traceOutbound } from "./telemetry";
import type {
  PhotonAdapterConfig,
  PhotonContent,
  PhotonEvent,
  PhotonMessage,
  PhotonSpace,
  PhotonThreadId,
  PhotonUser,
} from "./types";
import { verifyWebhookSignature } from "./webhook";

function isMessageEvent(event: PhotonEvent) {
  return (
    !event.unknown &&
    (event.type === "message.received" ||
      event.type === "message.updated" ||
      event.type === "message.deleted")
  );
}

const DEFAULT_BASE_URL = "https://api.photon.codes";
const TRAILING_SLASHES = /\/+$/u;

export class PhotonAdapter implements Adapter<PhotonThreadId, PhotonMessage> {
  readonly name = NAME;
  userName: string;

  private readonly agentUserId?: string;
  private chat: ChatInstance | null = null;
  private readonly client: PhotonClient;
  private logger?: Logger;
  private readonly webhookSecret?: string;

  constructor(config: PhotonAdapterConfig) {
    if (config?.apiVersion !== API_VERSION) {
      throw new ValidationError(
        NAME,
        `Set apiVersion to the supported date ${API_VERSION}`
      );
    }
    const projectId = config.projectId ?? process.env.PHOTON_PROJECT_ID;
    const apiKey = config.apiKey ?? process.env.PHOTON_API_KEY;
    if (!(projectId && apiKey)) {
      throw new ValidationError(
        NAME,
        "projectId and apiKey are required (or set PHOTON_PROJECT_ID and PHOTON_API_KEY)"
      );
    }
    this.webhookSecret = (
      config.webhookSecret ?? process.env.PHOTON_WEBHOOK_SECRET
    )?.trim();
    if (this.webhookSecret) {
      // Verifying nothing fails either way; only a malformed secret throws.
      try {
        verifyWebhookSignature(
          new Uint8Array(),
          new Headers(),
          this.webhookSecret
        );
      } catch {
        throw new ValidationError(
          NAME,
          "webhookSecret must be a whsec_ secret"
        );
      }
    }

    this.client = new PhotonClient({
      apiVersion: config.apiVersion,
      projectId,
      apiKey,
      baseUrl: (
        config.baseUrl ??
        process.env.PHOTON_API_URL ??
        DEFAULT_BASE_URL
      ).replace(TRAILING_SLASHES, ""),
    });
    this.userName = config.userName ?? "";
    this.logger = config.logger;
    this.agentUserId = config.agentUserId ?? process.env.PHOTON_AGENT_USER_ID;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
    this.userName ||= chat.getUserName();
    this.logger ??= chat.getLogger(NAME);
  }

  encodeThreadId({ spaceId, agentUserId, spaceKind }: PhotonThreadId): string {
    return `${NAME}:${spaceId}:${agentUserId}:${spaceKind}`;
  }

  decodeThreadId(threadId: string): PhotonThreadId {
    const parts = threadId.split(":");
    const [adapter, spaceId, agentUserId, spaceKind] = parts;
    if (
      parts.length !== 4 ||
      adapter !== NAME ||
      !spaceId ||
      !agentUserId ||
      !spaceKind
    ) {
      throw new ValidationError(NAME, `Invalid Photon thread ID: ${threadId}`);
    }
    return { spaceId, agentUserId, spaceKind };
  }

  channelIdFromThreadId(threadId: string): string {
    return `${NAME}:${this.decodeThreadId(threadId).spaceId}`;
  }

  isDM(threadId: string): boolean {
    return this.decodeThreadId(threadId).spaceKind === "direct";
  }

  /**
   * Handles a Photon webhook delivery: verifies its Standard Webhooks
   * signature, then routes its Message events into the Chat SDK. Every other
   * event is acknowledged so Photon does not retry it.
   */
  async handleWebhook(
    request: Request,
    options?: WebhookOptions
  ): Promise<Response> {
    if (!this.chat) {
      return new Response("Chat instance not initialized", { status: 500 });
    }
    if (!this.webhookSecret) {
      return new Response(
        "Webhook secret not configured (set PHOTON_WEBHOOK_SECRET)",
        { status: 500 }
      );
    }

    const body = new Uint8Array(await request.arrayBuffer());
    let event: PhotonEvent;
    try {
      event = parseWebhook(body, request.headers, {
        secret: this.webhookSecret,
      });
    } catch (error) {
      if (error instanceof WebhookVerificationError) {
        return new Response("Invalid webhook signature or event ID", {
          status: 401,
        });
      }
      if (error instanceof EventDecodeError) {
        return new Response(error.message, { status: 400 });
      }
      throw error;
    }

    this.routeEvent(event, options);
    return new Response(null, { status: 200 });
  }

  /**
   * Receives events over Photon's websocket instead of a webhook. Listens for
   * `durationMs` (`Infinity` listens until `abortSignal`), reconnecting as
   * needed, and keeps the last event it handled in the Chat SDK state so the
   * next connection resumes after it.
   */
  async startGatewayListener(
    options: WebhookOptions = {},
    durationMs = 180_000,
    abortSignal?: AbortSignal
  ): Promise<Response> {
    if (!this.chat) {
      return new Response("Chat instance not initialized", { status: 500 });
    }
    const gateway = {
      ...this.client.options,
      abortSignal,
      durationMs,
      logger: this.logger,
      onEvent: (event: PhotonEvent) => this.routeEvent(event, options),
      state: this.chat.getState(),
    };
    const listen = async () => {
      try {
        await listenForEvents(gateway);
      } catch (error) {
        this.logger?.error("Photon websocket listener failed", {
          error: String(error),
          ...(error instanceof ApiVersionError && {
            requested: error.requested,
            supportedVersions: error.supportedVersions,
          }),
        });
        if (options.waitUntil) {
          throw error;
        }
      }
    };
    const listener = listen();
    options.waitUntil?.(listener);
    return Response.json({ status: "listening", durationMs });
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage
  ): Promise<RawMessage<PhotonMessage>> {
    const text = toTextContent(message);
    const files = extractFiles(message);
    if (!(text || files.length)) {
      throw new ValidationError(NAME, "postMessage needs text or a file");
    }

    const sent: RawMessage<PhotonMessage>[] = [];
    if (text) {
      sent.push(await this.send(threadId, text, "postMessage"));
    }
    // Each file goes out as its own Message, in the order given.
    /* oxlint-disable no-await-in-loop */
    for (const file of files) {
      const attachmentId = await this.client.upload(file);
      sent.push(
        await this.send(
          threadId,
          { type: "attachment", attachmentId },
          "postMessage"
        )
      );
    }
    /* oxlint-enable no-await-in-loop */
    return sent[0] as RawMessage<PhotonMessage>;
  }

  // Photon cannot edit messages live on most platforms, so a streamed reply
  // goes out once, complete, instead of as a placeholder that gets edited.
  async stream(
    threadId: string,
    textStream: AsyncIterable<string | StreamChunk>
  ): Promise<RawMessage<PhotonMessage> | null> {
    let text = "";
    for await (const chunk of textStream) {
      if (typeof chunk === "string") {
        text += chunk;
      } else if (chunk.type === "markdown_text") {
        text += chunk.text;
      }
    }
    return text.trim() ? this.postMessage(threadId, { markdown: text }) : null;
  }

  async editMessage(
    _threadId: string,
    _messageId: string,
    _message: AdapterPostableMessage
  ): Promise<RawMessage<PhotonMessage>> {
    throw new NotImplementedError(
      "Photon's public API can't edit a sent Message yet",
      "editMessage"
    );
  }

  async deleteMessage(_threadId: string, messageId: string): Promise<void> {
    await this.client.call("deleteMessage", (projects, projectId) =>
      projects.deleteMessage({ path: { projectId, messageId } })
    );
  }

  async addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string
  ): Promise<void> {
    await this.send(
      threadId,
      { type: "reaction", reaction: defaultEmojiResolver.toGChat(emoji) },
      "addReaction",
      messageId
    );
  }

  async removeReaction(): Promise<void> {
    throw new NotImplementedError(
      "Photon removes a reaction by deleting the reaction's own Message, which can't be found from the reacted Message",
      "removeReaction"
    );
  }

  /** Opens the direct Space between `agentUserId` and a Photon User, creating it when needed. */
  async openDM(userId: string): Promise<string> {
    const { agentUserId } = this;
    if (!agentUserId) {
      throw new ValidationError(
        NAME,
        "openDM needs agentUserId (or PHOTON_AGENT_USER_ID), the Agent User that starts the conversation"
      );
    }
    const { platform } = await this.client.call<PhotonUser>(
      "openDM",
      (projects, projectId) => projects.getUser({ path: { projectId, userId } })
    );
    const space = await this.client.call<PhotonSpace | undefined>(
      "openDM",
      (projects, projectId) =>
        projects.createOrGetSpace({
          path: { projectId },
          body: { participantIds: [agentUserId, userId], platform },
        })
    );
    // A 202 has no Space yet; direct Spaces converge by participants, so a later call returns it.
    if (!space) {
      throw new AdapterError(
        "openDM: Photon accepted the Space but is still creating it; call openDM again shortly",
        NAME
      );
    }
    return this.encodeThreadId({
      spaceId: space.id,
      agentUserId,
      spaceKind: space.kind,
    });
  }

  // Typing is cosmetic, so a platform without it makes this a no-op instead of failing the reply.
  async startTyping(threadId: string): Promise<void> {
    const { spaceId, agentUserId } = this.decodeThreadId(threadId);
    await this.client
      .call("startTyping", (projects, projectId) =>
        projects.sendMessage({
          path: { projectId },
          body: {
            spaceId,
            senderId: agentUserId,
            content: { type: "typing", active: true },
          },
        })
      )
      .catch((error: unknown) => {
        if (!(error instanceof NotImplementedError)) {
          throw error;
        }
      });
  }

  // Photon's read state is per Space: everything received in it so far counts as read.
  async markAsRead(threadId: string, _messageId: string): Promise<void> {
    const { spaceId } = this.decodeThreadId(threadId);
    await this.client.call("markAsRead", (projects, projectId) =>
      projects.markSpaceRead({ path: { projectId, spaceId } })
    );
  }

  async fetchMessages(
    threadId: string,
    options: FetchOptions = {}
  ): Promise<FetchResult<PhotonMessage>> {
    const { spaceId, agentUserId } = this.decodeThreadId(threadId);
    const forward = options.direction === "forward";
    const page = await this.client.call<{
      items: PhotonMessage[];
      nextPageToken?: string;
    }>("fetchMessages", (projects, projectId) =>
      projects.listMessages({
        path: { projectId },
        query: {
          spaceId,
          perspectiveUserId: agentUserId,
          // The API rejects a pageSize above 200; a capped page still returns its cursor.
          pageSize: Math.min(options.limit ?? 50, 200),
          order: forward ? "asc" : "desc",
          pageToken: options.cursor || undefined,
        },
      })
    );

    const items = forward ? page.items : page.items.toReversed();
    const messages = await Promise.all(
      items
        .map((raw) => ({ raw, parts: readContent(raw.content) }))
        .filter(({ parts }) => parts.text || parts.attachmentIds.length)
        .map(({ raw, parts }) =>
          toChatMessage(this.client, raw, threadId, parts)
        )
    );
    return { messages, nextCursor: page.nextPageToken };
  }

  async fetchThread(threadId: string): Promise<ThreadInfo> {
    const { spaceId } = this.decodeThreadId(threadId);
    const space = await this.client.call<PhotonSpace>(
      "fetchThread",
      (projects, projectId) =>
        projects.getSpace({ path: { projectId, spaceId } })
    );
    return {
      id: threadId,
      channelId: this.channelIdFromThreadId(threadId),
      isDM: space.kind === "direct",
      metadata: { space },
    };
  }

  parseMessage(raw: PhotonMessage): Message<PhotonMessage> {
    const threadId = this.threadIdOf(raw);
    if (!threadId) {
      throw new ValidationError(NAME, `Message ${raw.id} has no Agent User`);
    }
    const parts = readContent(raw.content);
    return buildChatMessage(
      raw,
      threadId,
      parts,
      parts.attachmentIds.map((id) => toAttachment(this.client, id))
    );
  }

  renderFormatted(content: FormattedContent): string {
    return stringifyMarkdown(content);
  }

  rehydrateAttachment(attachment: Attachment): Attachment {
    const id = attachment.fetchMetadata?.attachmentId;
    return id
      ? { ...attachment, fetchData: () => this.client.download(id) }
      : attachment;
  }

  /**
   * Routes inbound Messages into the Chat SDK: `message.received` as a message
   * or an added reaction, `message.updated` as an edit, and `message.deleted`
   * as a deletion or a removed reaction. Other events, and the Agents' own
   * Messages, are ignored.
   */
  private routeEvent(event: PhotonEvent, options?: WebhookOptions): void {
    if (!isMessageEvent(event)) {
      return;
    }
    const raw = event.data.object;
    if (raw.status !== "received") {
      return;
    }
    const threadId = this.threadIdOf(raw);
    if (!threadId) {
      this.logger?.warn("Photon message has no receiving Agent; skipped", {
        messageId: raw.id,
      });
      return;
    }
    const { content, parentMessageId } = raw;
    const deleted = event.type === "message.deleted";
    // A removed reaction is the deletion of the reaction's own Message.
    if (parentMessageId && content.type === "reaction") {
      // An image reaction has no emoji to name it by, so it is not routed.
      if (!("reaction" in content) || typeof content.reaction !== "string") {
        return;
      }
      this.chat?.processReaction(
        {
          adapter: this,
          added: !deleted,
          emoji: defaultEmojiResolver.fromGChat(content.reaction),
          rawEmoji: content.reaction,
          messageId: parentMessageId,
          threadId,
          user: toAuthor(raw),
          raw,
        },
        options
      );
      return;
    }
    if (deleted) {
      this.chat?.processMessageDeleted(
        {
          adapter: this,
          channelId: this.channelIdFromThreadId(threadId),
          threadId,
          messageId: raw.id,
          deletedAt: new Date(raw.deletedAt as string),
          raw,
        },
        options
      );
      return;
    }
    if (
      parentMessageId &&
      this.routeLegacyAction(raw, parentMessageId, threadId, options)
    ) {
      return;
    }
    const parts = readContent(content);
    if (!(parts.text || parts.attachmentIds.length)) {
      return;
    }
    if (event.type === "message.updated") {
      this.chat?.processMessageUpdated(
        {
          adapter: this,
          threadId,
          message: async () => {
            const message = await toChatMessage(
              this.client,
              raw,
              threadId,
              parts
            );
            message.metadata.edited = true;
            message.metadata.editedAt = new Date(raw.updatedAt as string);
            return message;
          },
        },
        options
      );
      return;
    }
    this.processOnce(
      raw,
      threadId,
      () => toChatMessage(this.client, raw, threadId, parts),
      options
    );
  }

  // Claims the Message before tracing it, so a redelivery records no second process span.
  private processOnce(
    raw: PhotonMessage,
    threadId: string,
    message: () => Promise<Message>,
    options?: WebhookOptions
  ): void {
    const { chat } = this;
    if (!chat) {
      return;
    }
    // shortcut: reads the Chat SDK's private dedupeTtlMs (a test pins it), switch to a public accessor once the SDK has one.
    const ttlMs =
      (chat as { _dedupeTtlMs?: number })._dedupeTtlMs ?? DEDUPE_TTL_MS;
    const run = async () => {
      // The SDK's own dedupe key, so versions before and after this one share claims.
      const first =
        options?.deduplicate === false ||
        (await chat
          .getState()
          .setIfNotExists(`dedupe:${NAME}:${raw.id}`, true, ttlMs));
      if (first) {
        // The returned task already covers the handler, so the SDK registers no second one.
        await traceInbound(raw, () =>
          chat.processMessage(this, threadId, message, {
            ...options,
            deduplicate: false,
            waitUntil: undefined,
          })
        );
      }
    };
    const task = run();
    const tracked = (async () => {
      try {
        await task;
      } catch (error) {
        this.logger?.error("Photon message processing failed", {
          messageId: raw.id,
          error,
        });
      }
    })();
    options?.waitUntil?.(options.propagateHandlerErrors ? task : tracked);
  }

  // Where Photon still sends an edit or a deletion as message.received content,
  // that content names the original Message in parentMessageId.
  private routeLegacyAction(
    raw: PhotonMessage,
    parentMessageId: string,
    threadId: string,
    options?: WebhookOptions
  ): boolean {
    const { content } = raw;
    if (content.type === "message.update") {
      const updated = content.content as PhotonContent;
      this.chat?.processMessageUpdated(
        {
          adapter: this,
          threadId,
          message: async () => {
            const message = await toChatMessage(
              this.client,
              { ...raw, id: parentMessageId, content: updated },
              threadId,
              readContent(updated)
            );
            message.metadata.edited = true;
            message.metadata.editedAt = message.metadata.dateSent;
            return message;
          },
        },
        options
      );
      return true;
    }
    if (content.type === "message.delete") {
      const routed = this.routeDelete(raw, parentMessageId, threadId, options);
      options?.waitUntil?.(routed);
      return true;
    }
    return false;
  }

  // A removed reaction arrives as the deletion of the reaction's own Message,
  // so the deleted Message decides which handler hears about it. The Chat SDK
  // logs a failing handler itself, so its rejection ends here.
  private async routeDelete(
    raw: PhotonMessage,
    deletedId: string,
    threadId: string,
    options?: WebhookOptions
  ): Promise<void> {
    let deleted: PhotonMessage;
    try {
      deleted = await this.client.call<PhotonMessage>(
        "handleWebhook",
        (projects, projectId) =>
          projects.getMessage({ path: { projectId, messageId: deletedId } })
      );
    } catch (error) {
      this.logger?.error("Photon delete could not be routed", {
        messageId: raw.id,
        error: String(error),
      });
      return;
    }
    if (deleted.content.type === "reaction" && deleted.parentMessageId) {
      const { reaction } = deleted.content;
      // An image reaction has no emoji to name it by, so it is not routed.
      if (typeof reaction !== "string") {
        return;
      }
      const removal = this.chat?.processReaction(
        {
          adapter: this,
          added: false,
          emoji: defaultEmojiResolver.fromGChat(reaction),
          rawEmoji: reaction,
          messageId: deleted.parentMessageId,
          threadId,
          user: toAuthor(raw),
          raw,
        },
        options
      );
      await Promise.allSettled([removal]);
      return;
    }
    const deletion = this.chat?.processMessageDeleted(
      {
        adapter: this,
        channelId: this.channelIdFromThreadId(threadId),
        threadId,
        messageId: deletedId,
        deletedAt: new Date(raw.timestamps.receivedAt ?? raw.createdAt),
        raw,
      },
      options
    );
    await Promise.allSettled([deletion]);
  }

  private threadIdOf(raw: PhotonMessage): string | undefined {
    const agent = raw.status === "received" ? raw.receivedBy : raw.sentBy;
    return agent
      ? this.encodeThreadId({
          spaceId: raw.space.id,
          agentUserId: agent.id,
          spaceKind: raw.space.kind,
        })
      : undefined;
  }

  private async send(
    threadId: string,
    content: SendContent,
    feature: string,
    parentMessageId?: string
  ): Promise<RawMessage<PhotonMessage>> {
    const { spaceId, agentUserId } = this.decodeThreadId(threadId);
    const post = async (): Promise<RawMessage<PhotonMessage>> => {
      const raw = await this.client.call<PhotonMessage>(
        feature,
        (projects, projectId) =>
          projects.sendMessage({
            path: { projectId },
            body: { spaceId, senderId: agentUserId, content, parentMessageId },
          })
      );
      return { id: raw.id, threadId, raw };
    };
    return parentMessageId ? post() : traceOutbound(spaceId, post);
  }
}

export function createPhotonAdapter(
  config: PhotonAdapterConfig
): PhotonAdapter {
  return new PhotonAdapter(config);
}
