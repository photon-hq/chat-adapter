import { createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { ApiVersionRetiredError } from "@photon-ai/api";
import type { ChatInstance, Message, WebhookOptions } from "chat";
import {
  ConsoleLogger,
  emoji,
  NotImplementedError,
  paragraph,
  root,
  text,
} from "chat";
import { describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";

import { createPhotonAdapter } from "../src/index";
import type { PhotonAdapterConfig, PhotonMessage } from "../src/index";

const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const PROJECT = "pho_prj_00000000000000000000000001";
const SPACE = "pho_spc_00000000000000000000000001";
const AGENT = "pho_usr_00000000000000000000000001";
const PEER = "pho_usr_00000000000000000000000002";
const ATTACHMENT = "pho_att_00000000000000000000000001";
const THREAD = `photon:${SPACE}:${AGENT}:direct`;
const UUID = /^[0-9a-f-]{36}$/u;
const MULTIPART_BOUNDARY = /^multipart\/related; boundary=(?<boundary>.+)$/u;

const received: PhotonMessage = {
  id: "pho_msg_00000000000000000000000001",
  projectId: PROJECT,
  platform: "imessage",
  status: "received",
  space: {
    id: SPACE,
    projectId: PROJECT,
    kind: "direct",
    platform: "imessage",
    participantIds: [AGENT, PEER],
    details: {},
    metadata: {},
  },
  sentBy: {
    id: PEER,
    projectId: PROJECT,
    handle: "+12025550102",
    kind: "contact",
    platform: "imessage",
    details: {},
    metadata: {},
  },
  receivedBy: {
    id: AGENT,
    projectId: PROJECT,
    handle: "+12025550101",
    kind: "agent",
    platform: "imessage",
    details: {},
    metadata: {},
  },
  content: {
    type: "group",
    parts: [
      { type: "text", format: "plain", text: "What's in this photo?" },
      { type: "attachment", attachmentId: ATTACHMENT },
    ],
  },
  createdAt: "2026-11-04T10:00:01.000Z",
  updatedAt: "2026-11-04T10:00:01.000Z",
  deletedAt: null,
  metadata: {},
  timestamps: { receivedAt: "2026-11-04T10:00:00.000Z" },
};

function signedRequest(
  event: unknown,
  id = "pho_evt_00000000000000000000000001",
  body = JSON.stringify(event)
) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", Buffer.alloc(32, 7))
    .update(`${id}.${timestamp}.${body}`)
    .digest("base64");
  return new Request("https://bot.example/api/webhooks/photon", {
    method: "POST",
    body,
    headers: {
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
    },
  });
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

const sent = (content: unknown) =>
  json(
    {
      ...received,
      id: "pho_msg_00000000000000000000000002",
      status: "dispatched",
      sentBy: received.receivedBy,
      content,
    },
    202
  );

async function* chunks() {
  yield "Hello";
  yield { type: "markdown_text" as const, text: ", **world**" };
  yield {
    type: "task_update" as const,
    id: "1",
    title: "search",
    status: "complete" as const,
  };
}

let fetchMock: Mock<typeof fetch>;
let requestBodies: string[];
let processMessage: Mock<ChatInstance["processMessage"]>;
let processReaction: Mock<ChatInstance["processReaction"]>;
let processMessageUpdated: Mock<ChatInstance["processMessageUpdated"]>;
let processMessageDeleted: Mock<ChatInstance["processMessageDeleted"]>;

async function setup(config: Partial<PhotonAdapterConfig> = {}) {
  fetchMock = vi.fn<typeof fetch>();
  requestBodies = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    requestBodies.push(await request.clone().text());
    return fetchMock(request);
  });
  const adapter = createPhotonAdapter({
    apiVersion: "2026-07-01",
    projectId: PROJECT,
    apiKey: "pho_sk_test",
    webhookSecret: SECRET,
    ...config,
  });
  processMessage = vi.fn<ChatInstance["processMessage"]>();
  processReaction = vi.fn<ChatInstance["processReaction"]>();
  processMessageUpdated = vi.fn<ChatInstance["processMessageUpdated"]>();
  processMessageDeleted = vi.fn<ChatInstance["processMessageDeleted"]>();
  await adapter.initialize({
    getLogger: () => ({
      debug() {},
      info() {},
      warn() {},
      error() {},
      child() {
        return this;
      },
    }),
    getUserName: () => "mybot",
    getState: () => ({ setIfNotExists: () => Promise.resolve(true) }),
    processMessage,
    processReaction,
    processMessageUpdated,
    processMessageDeleted,
  } as unknown as ChatInstance);
  return adapter;
}

/** Delivers a webhook, answering the adapter's API calls with `responses`, and waits for its routing to finish. */
async function receive(request: Request, ...responses: Response[]) {
  const adapter = await setup();
  for (const response of responses) {
    fetchMock.mockResolvedValueOnce(response);
  }
  const tasks: Promise<unknown>[] = [];
  await adapter.handleWebhook(request, {
    waitUntil: (task) => tasks.push(task),
  });
  await Promise.all(tasks);
  return adapter;
}

/** Stands in for a Chat SDK process call whose handler throws once released, logging and tracking it as the SDK does. */
function throwingHandler() {
  let release!: () => void;
  // oxlint-disable-next-line promise/avoid-new -- controlled test synchronization
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = (_event: unknown, options?: WebhookOptions) => {
    const task = released.then(() => {
      throw new Error("handler-rejected");
    });
    const tracked = task.catch(() => {});
    options?.waitUntil?.(tracked);
    return task;
  };
  return { release, run };
}

/** Collects the reasons of unhandled rejections raised while `run` executes and one macrotask after it. */
async function unhandledRejections(run: () => Promise<void>) {
  const reasons: unknown[] = [];
  const listener = (reason: unknown) => reasons.push(reason);
  process.on("unhandledRejection", listener);
  try {
    await run();
    await delay(10);
  } finally {
    process.off("unhandledRejection", listener);
  }
  return reasons;
}

function call(index: number) {
  const [request] = fetchMock.mock.calls[index] as [Request];
  return {
    url: new URL(request.url),
    method: request.method,
    headers: request.headers,
    body: requestBodies[index] as string,
  };
}

/** Every call the adapter made into the Chat SDK's process functions. */
const routed = () => [
  ...processReaction.mock.calls,
  ...processMessage.mock.calls,
  ...processMessageUpdated.mock.calls,
  ...processMessageDeleted.mock.calls,
];

describe("handleWebhook", () => {
  const event = {
    id: "pho_evt_00000000000000000000000001",
    type: "message.received",
    apiVersion: "2026-07-01",
    source: "imessage.photon",
    timestamp: "2026-11-04T10:00:01.000Z",
    data: { projectId: PROJECT, object: received },
  };

  it("routes message.received to the Space thread of the receiving Agent", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(
      json({
        id: ATTACHMENT,
        contentType: "image/jpeg",
        filename: "IMG_1.jpeg",
        sizeBytes: 2048,
      })
    );

    const tasks: Promise<unknown>[] = [];
    const response = await adapter.handleWebhook(signedRequest(event), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);

    expect(response.status).toBe(200);
    expect(processMessage).toHaveBeenCalledExactlyOnceWith(
      adapter,
      THREAD,
      expect.any(Function),
      expect.objectContaining({ deduplicate: false })
    );
    expect(adapter.isDM(THREAD)).toBeTruthy();

    const factory = processMessage.mock.calls[0]?.[2] as () => Promise<Message>;
    await expect(factory()).resolves.toMatchObject({
      text: "What's in this photo?",
      author: {
        userId: PEER,
        userName: "+12025550102",
        isMe: false,
        isBot: false,
      },
      metadata: { dateSent: new Date("2026-11-04T10:00:00.000Z") },
      attachments: [
        {
          type: "image",
          mimeType: "image/jpeg",
          name: "IMG_1.jpeg",
          size: 2048,
        },
      ],
    });
    expect(call(0).url.pathname).toBe(
      `/v1/projects/${PROJECT}/attachments/${ATTACHMENT}`
    );
  });

  it("keeps the message when an attachment lookup fails", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(
      json({ code: "UPSTREAM_UNAVAILABLE" }, 503)
    );

    const tasks: Promise<unknown>[] = [];
    await adapter.handleWebhook(signedRequest(event), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);

    const factory = processMessage.mock.calls[0]?.[2] as () => Promise<Message>;
    await expect(factory()).resolves.toMatchObject({
      text: "What's in this photo?",
      attachments: [
        { type: "file", fetchMetadata: { attachmentId: ATTACHMENT } },
      ],
    });
  });

  it("rejects a bad signature", async () => {
    const adapter = await setup();
    const request = signedRequest(event);
    request.headers.set("webhook-signature", "v1,AAAA");
    const response = await adapter.handleWebhook(request);
    expect(response.status).toBe(401);
    expect(processMessage).not.toHaveBeenCalled();
  });

  it("rejects an event whose ID differs from the signed webhook ID", async () => {
    const adapter = await setup();
    const response = await adapter.handleWebhook(
      signedRequest(event, "pho_evt_00000000000000000000000009")
    );
    expect(response.status).toBe(401);
  });

  it("answers 400 to a signed body that is not JSON", async () => {
    const adapter = await setup();
    const response = await adapter.handleWebhook(
      signedRequest(undefined, undefined, "not json")
    );
    expect(response.status).toBe(400);
    expect(processMessage).not.toHaveBeenCalled();
  });

  it("acknowledges other events without routing them", async () => {
    const adapter = await setup();
    const response = await adapter.handleWebhook(
      signedRequest({ ...event, type: "space.typing.updated" })
    );
    expect(response.status).toBe(200);
    expect(processMessage).not.toHaveBeenCalled();
  });

  const ORIGINAL = "pho_msg_00000000000000000000000005";
  const inbound = (object: Partial<PhotonMessage>, type = event.type) =>
    signedRequest({
      ...event,
      type,
      data: {
        projectId: PROJECT,
        object: { ...received, parentMessageId: ORIGINAL, ...object },
      },
    });

  it("routes an inbound reaction to the reaction handlers", async () => {
    const adapter = await receive(
      inbound({ content: { type: "reaction", reaction: "👍" } })
    );
    expect(processReaction).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        adapter,
        added: true,
        emoji: emoji.thumbs_up,
        rawEmoji: "👍",
        messageId: ORIGINAL,
        threadId: THREAD,
        user: expect.objectContaining({ userId: PEER, isMe: false }),
      }),
      expect.anything()
    );
    expect(processMessage).not.toHaveBeenCalled();
  });

  it("skips image reactions, which have no emoji", async () => {
    const image = { type: "reaction", kind: "image", attachmentId: ATTACHMENT };
    const reaction = "pho_msg_00000000000000000000000006";

    await receive(inbound({ content: image }));
    expect(routed()).toStrictEqual([]);
    await receive(
      inbound(
        {
          id: reaction,
          content: image,
          deletedAt: "2026-11-04T10:05:00.000Z",
        },
        "message.deleted"
      )
    );
    expect(routed()).toStrictEqual([]);
    await receive(
      inbound({
        parentMessageId: reaction,
        content: { type: "message.delete" },
      }),
      json({
        ...received,
        id: reaction,
        parentMessageId: ORIGINAL,
        content: image,
      })
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(routed()).toStrictEqual([]);
  });

  it("routes an inbound edit as the updated original Message", async () => {
    await receive(
      inbound({
        content: {
          type: "message.update",
          content: { type: "text", format: "plain", text: "fixed" },
        },
      })
    );
    const update = processMessageUpdated.mock.calls[0]?.[0];
    expect(update?.threadId).toBe(THREAD);
    const factory = update?.message as () => Promise<Message>;
    await expect(factory()).resolves.toMatchObject({
      id: ORIGINAL,
      text: "fixed",
      metadata: { edited: true },
    });
    expect(processMessage).not.toHaveBeenCalled();
  });

  it("routes the removal of a reaction, which deletes the reaction's Message", async () => {
    const reaction = "pho_msg_00000000000000000000000006";
    await receive(
      inbound({
        parentMessageId: reaction,
        content: { type: "message.delete" },
      }),
      json({
        ...received,
        id: reaction,
        parentMessageId: ORIGINAL,
        content: { type: "reaction", reaction: "❤️" },
      })
    );
    expect(call(0).url.pathname).toBe(
      `/v1/projects/${PROJECT}/messages/${reaction}`
    );
    expect(processReaction).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        added: false,
        emoji: emoji.heart,
        messageId: ORIGINAL,
        threadId: THREAD,
      }),
      expect.anything()
    );
    expect(processMessageDeleted).not.toHaveBeenCalled();
  });

  it("routes the deletion of any other Message to the delete handlers", async () => {
    const adapter = await receive(
      inbound({ content: { type: "message.delete" } }),
      json({ ...received, id: ORIGINAL })
    );
    expect(processMessageDeleted).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        adapter,
        messageId: ORIGINAL,
        threadId: THREAD,
        channelId: `photon:${SPACE}`,
      }),
      expect.anything()
    );
    expect(processReaction).not.toHaveBeenCalled();
  });

  it("logs a failed legacy delete lookup without dispatching or rejecting", async () => {
    const logger = new ConsoleLogger("silent");
    const error = vi.spyOn(logger, "error");
    const adapter = await setup({ logger });
    fetchMock.mockResolvedValueOnce(json({ code: "NOT_FOUND" }, 404));
    const tasks: Promise<unknown>[] = [];
    const response = await adapter.handleWebhook(
      inbound({ content: { type: "message.delete" } }),
      { waitUntil: (task) => tasks.push(task) }
    );

    expect(response.status).toBe(200);
    await expect(Promise.all(tasks)).resolves.toStrictEqual([undefined]);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      "Photon delete could not be routed",
      {
        messageId: received.id,
        error: expect.stringContaining("404 NOT_FOUND"),
      }
    );
    expect([
      ...processMessageDeleted.mock.calls,
      ...processReaction.mock.calls,
      ...processMessage.mock.calls,
      ...processMessageUpdated.mock.calls,
    ]).toStrictEqual([]);
  });

  describe.each([
    {
      target: "message",
      deletedId: ORIGINAL,
      deleted: () => json({ ...received, id: ORIGINAL }),
      handler: () => processMessageDeleted,
    },
    {
      target: "reaction",
      deletedId: "pho_msg_00000000000000000000000006",
      deleted: () =>
        json({
          ...received,
          id: "pho_msg_00000000000000000000000006",
          parentMessageId: ORIGINAL,
          content: { type: "reaction", reaction: "❤️" },
        }),
      handler: () => processReaction,
    },
  ])(
    "when the handler for a deleted $target throws",
    ({ deletedId, deleted, handler }) => {
      const deletion = () =>
        inbound({
          parentMessageId: deletedId,
          content: { type: "message.delete" },
        });

      it("acknowledges the webhook without an unhandled rejection", async () => {
        const reasons = await unhandledRejections(async () => {
          const adapter = await setup();
          fetchMock.mockResolvedValueOnce(deleted());
          const { release, run } = throwingHandler();
          handler().mockImplementation(run);
          const response = await adapter.handleWebhook(deletion());
          expect(response.status).toBe(200);
          await vi.waitFor(() => expect(handler()).toHaveBeenCalledOnce());
          release();
        });
        expect(reasons).toStrictEqual([]);
      });

      it("hands waitUntil only tasks that fulfil once the handler finishes", async () => {
        const tasks: Promise<unknown>[] = [];
        let results: PromiseSettledResult<unknown>[] = [];
        const reasons = await unhandledRejections(async () => {
          const adapter = await setup();
          fetchMock.mockResolvedValueOnce(deleted());
          const { release, run } = throwingHandler();
          handler().mockImplementation(run);
          const response = await adapter.handleWebhook(deletion(), {
            waitUntil: (task) => tasks.push(task),
          });
          expect(response.status).toBe(200);
          await vi.waitFor(() => expect(handler()).toHaveBeenCalledOnce());
          let settled = 0;
          const all = Promise.allSettled(
            tasks.map((task) =>
              task.finally(() => {
                settled += 1;
              })
            )
          );
          await delay(10);
          expect(settled).toBe(0);
          release();
          results = await all;
        });
        expect(reasons).toStrictEqual([]);
        expect(tasks).toHaveLength(2);
        expect(results).toStrictEqual(
          tasks.map(() => ({ status: "fulfilled", value: undefined }))
        );
      });
    }
  );

  it("routes message.updated as the edited Message", async () => {
    await receive(
      inbound(
        {
          id: ORIGINAL,
          parentMessageId: undefined,
          content: { type: "text", format: "plain", text: "fixed" },
          updatedAt: "2026-11-04T10:05:00.000Z",
        },
        "message.updated"
      )
    );
    const update = processMessageUpdated.mock.calls[0]?.[0];
    expect(update?.threadId).toBe(THREAD);
    const factory = update?.message as () => Promise<Message>;
    await expect(factory()).resolves.toMatchObject({
      id: ORIGINAL,
      text: "fixed",
      metadata: {
        edited: true,
        editedAt: new Date("2026-11-04T10:05:00.000Z"),
      },
    });
    expect(processMessage).not.toHaveBeenCalled();
  });

  it("routes the deletion of a reaction's Message as its removal", async () => {
    await receive(
      inbound(
        {
          id: "pho_msg_00000000000000000000000006",
          content: { type: "reaction", reaction: "❤️" },
          deletedAt: "2026-11-04T10:05:00.000Z",
        },
        "message.deleted"
      )
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(processReaction).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        added: false,
        emoji: emoji.heart,
        messageId: ORIGINAL,
        threadId: THREAD,
      }),
      expect.anything()
    );
    expect(processMessageDeleted).not.toHaveBeenCalled();
  });

  it("routes message.deleted for any other Message to the delete handlers", async () => {
    const adapter = await receive(
      inbound(
        {
          id: ORIGINAL,
          parentMessageId: undefined,
          deletedAt: "2026-11-04T10:05:00.000Z",
        },
        "message.deleted"
      )
    );
    expect(processMessageDeleted).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        adapter,
        messageId: ORIGINAL,
        threadId: THREAD,
        channelId: `photon:${SPACE}`,
        deletedAt: new Date("2026-11-04T10:05:00.000Z"),
      }),
      expect.anything()
    );
    expect(processReaction).not.toHaveBeenCalled();
  });

  it("ignores edits and deletions of the Agents' own Messages", async () => {
    const own = {
      status: "delivered",
      sentBy: received.receivedBy,
      receivedBy: received.sentBy,
      parentMessageId: undefined,
      timestamps: {
        dispatchedAt: "2026-11-04T10:00:01.000Z",
        deliveredAt: "2026-11-04T10:00:02.000Z",
      },
    } as Partial<PhotonMessage>;
    await receive(inbound(own, "message.updated"));
    expect(processMessageUpdated).not.toHaveBeenCalled();
    await receive(
      inbound(
        { ...own, deletedAt: "2026-11-04T10:05:00.000Z" },
        "message.deleted"
      )
    );
    expect(processMessageDeleted).not.toHaveBeenCalled();
  });
});

describe("sending", () => {
  it("posts Markdown as the thread's Agent, without raw HTML", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(sent({}));

    const result = await adapter.postMessage(THREAD, {
      markdown: "**Hi**<br>there",
    });

    const request = call(0);
    expect(`${request.method} ${request.url}`).toBe(
      `POST https://api.photon.codes/v1/projects/${PROJECT}/messages`
    );
    expect(request.headers.get("authorization")).toBe("Bearer pho_sk_test");
    expect(request.headers.get("idempotency-key")).toMatch(UUID);
    expect(JSON.parse(request.body)).toStrictEqual({
      spaceId: SPACE,
      senderId: AGENT,
      content: { type: "text", format: "markdown", text: "**Hi**there" },
    });
    expect(result).toMatchObject({
      id: "pho_msg_00000000000000000000000002",
      threadId: THREAD,
    });
  });

  it("sends plain strings as plain text", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(sent({}));
    await adapter.postMessage(THREAD, "2 * 3 = 6");
    expect(JSON.parse(call(0).body).content).toStrictEqual({
      type: "text",
      format: "plain",
      text: "2 * 3 = 6",
    });
  });

  it("uploads files as multipart/related, then sends them", async () => {
    const adapter = await setup();
    fetchMock
      .mockResolvedValueOnce(
        json({ id: ATTACHMENT, contentType: "image/png", sizeBytes: 3 }, 201)
      )
      .mockResolvedValueOnce(sent({}));

    await adapter.postMessage(THREAD, {
      raw: "",
      files: [{ filename: "dot.png", data: Buffer.from([1, 2, 3]) }],
    });

    const upload = call(0);
    expect(upload.url.pathname).toBe(`/v1/projects/${PROJECT}/attachments`);
    const boundary = upload.headers
      .get("content-type")
      ?.match(MULTIPART_BOUNDARY)?.groups?.boundary;
    expect(boundary).toBeTruthy();
    expect(upload.headers.get("idempotency-key")).toBeTruthy();
    const body = Buffer.from(upload.body);
    expect(body).toStrictEqual(
      Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Type: application/json\r\n\r\n{"contentType":"image/png","filename":"dot.png","sizeBytes":3}\r\n--${boundary}\r\nContent-Type: image/png\r\n\r\n`
        ),
        Buffer.from([1, 2, 3]),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ])
    );
    expect(JSON.parse(call(1).body).content).toStrictEqual({
      type: "attachment",
      attachmentId: ATTACHMENT,
    });
  });

  it("deletes with the delete operation and reacts against the parent Message", async () => {
    const adapter = await setup();
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 202 }))
      .mockResolvedValueOnce(sent({}));
    const parent = "pho_msg_00000000000000000000000002";

    await adapter.deleteMessage(THREAD, parent);
    await adapter.addReaction(THREAD, parent, "thumbs_up");

    expect([call(0).method, call(0).url.pathname]).toStrictEqual([
      "DELETE",
      `/v1/projects/${PROJECT}/messages/${parent}`,
    ]);
    expect(JSON.parse(call(1).body)).toMatchObject({
      parentMessageId: parent,
      content: { type: "reaction", reaction: "👍" },
    });
  });

  it("can't edit, which Photon's API doesn't offer", async () => {
    const adapter = await setup();
    await expect(
      adapter.editMessage(THREAD, "pho_msg_00000000000000000000000002", "x")
    ).rejects.toBeInstanceOf(NotImplementedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("collects a stream into one message", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(sent({}));

    await adapter.stream(THREAD, chunks());

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(call(0).body).content.text).toBe("Hello, **world**");
  });

  it("raises NotImplementedError when the platform lacks the content type", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(
      json(
        {
          code: "UNSUPPORTED_CONTENT",
          status: 422,
          title: "Unsupported Content",
          detail: "sms does not support reaction",
        },
        422
      )
    );
    await expect(
      adapter.addReaction(
        THREAD,
        "pho_msg_00000000000000000000000002",
        "thumbs_up"
      )
    ).rejects.toBeInstanceOf(NotImplementedError);
  });

  it("preserves the SDK error and supported dates when Photon retires the API date", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(
      json(
        {
          type: "https://photon.codes/docs/problems/retired-api-version",
          code: "RETIRED_API_VERSION",
          status: 410,
          title: "Retired API Version",
          detail: "API version 2026-07-01 is retired",
          supportedVersions: ["2027-01-01"],
        },
        410
      )
    );
    const failure = adapter.fetchThread(THREAD);
    await expect(failure).rejects.toBeInstanceOf(ApiVersionRetiredError);
    await expect(failure).rejects.toMatchObject({
      code: "RETIRED_API_VERSION",
      requested: "2026-07-01",
      supportedVersions: ["2027-01-01"],
    });
  });

  it("opens a DM from the configured Agent", async () => {
    const adapter = await setup({ agentUserId: AGENT });
    fetchMock
      .mockResolvedValueOnce(json({ ...received.sentBy }))
      .mockResolvedValueOnce(json({ ...received.space }));

    await expect(adapter.openDM(PEER)).resolves.toBe(THREAD);
    expect(call(0).url.pathname).toBe(`/v1/projects/${PROJECT}/users/${PEER}`);
    expect(JSON.parse(call(1).body)).toStrictEqual({
      participantIds: [AGENT, PEER],
      platform: "imessage",
    });
    expect(call(1).headers.get("idempotency-key")).toMatch(UUID);
  });

  it("asks for another openDM while Photon is still creating the Space", async () => {
    const adapter = await setup({ agentUserId: AGENT });
    fetchMock
      .mockResolvedValueOnce(json({ ...received.sentBy }))
      .mockResolvedValueOnce(new Response(null, { status: 202 }));

    await expect(adapter.openDM(PEER)).rejects.toThrow(
      "Photon accepted the Space but is still creating it"
    );
  });

  it("needs an Agent to open a DM from", async () => {
    const adapter = await setup();
    await expect(adapter.openDM(PEER)).rejects.toThrow(
      "openDM needs agentUserId"
    );
  });

  it("starts typing as the thread's Agent", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(sent({ type: "typing", active: true }));
    await adapter.startTyping(THREAD);
    expect(call(0).url.pathname).toBe(`/v1/projects/${PROJECT}/messages`);
    expect(JSON.parse(call(0).body)).toStrictEqual({
      spaceId: SPACE,
      senderId: AGENT,
      content: { type: "typing", active: true },
    });
  });

  it("marks the thread's Space read", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 202 }));
    await adapter.markAsRead(THREAD, "pho_msg_00000000000000000000000001");
    expect([call(0).method, call(0).url.pathname]).toStrictEqual([
      "POST",
      `/v1/projects/${PROJECT}/spaces/${SPACE}/read`,
    ]);
  });

  it("reads the thread's Space and downloads attachments within the project", async () => {
    const adapter = await setup();
    fetchMock
      .mockResolvedValueOnce(json({ ...received.space }))
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3])));
    await expect(adapter.fetchThread(THREAD)).resolves.toMatchObject({
      isDM: true,
    });
    const [attachment] = adapter.parseMessage(received).attachments;
    await expect(attachment?.fetchData?.()).resolves.toStrictEqual(
      Buffer.from([1, 2, 3])
    );
    expect([call(0).url.pathname, call(1).url.pathname]).toStrictEqual([
      `/v1/projects/${PROJECT}/spaces/${SPACE}`,
      `/v1/projects/${PROJECT}/attachments/${ATTACHMENT}/content`,
    ]);
  });
});

describe("startTyping", () => {
  it("is a no-op where the platform has no typing", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(
      json(
        {
          code: "OPERATION_UNAVAILABLE",
          status: 422,
          detail: "sms has no typing",
        },
        422
      )
    );
    await expect(adapter.startTyping(THREAD)).resolves.toBeUndefined();
  });

  it("still throws other failures", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(json({ code: "FORBIDDEN" }, 403));
    await expect(adapter.startTyping(THREAD)).rejects.toThrow(
      "startTyping failed with 403 FORBIDDEN"
    );
  });
});

describe("fetchMessages", () => {
  it("uses a fetch patched in after the adapter was created", async () => {
    const adapter = await setup();
    const patched = vi.fn<typeof fetch>(() =>
      Promise.resolve(json({ items: [] }))
    );
    vi.stubGlobal("fetch", patched);

    await adapter.fetchMessages(THREAD);
    expect(patched).toHaveBeenCalledOnce();
  });

  it("returns a Message from a platform the SDK does not know as the API sent it", async () => {
    const adapter = await setup();
    const signal = JSON.parse(
      JSON.stringify(received).replaceAll('"imessage"', '"signal"')
    );
    signal.metadata = { platform: "UNKNOWN", raw: { a: 1 }, note: "x" };
    fetchMock.mockResolvedValueOnce(json({ items: [signal] }));

    const page = await adapter.fetchMessages(THREAD);
    expect(page.messages.map((message) => message.raw)).toStrictEqual([signal]);
  });

  it("keeps the cursor when an Agent's history page has only ignored content", async () => {
    const adapter = await setup();
    fetchMock.mockImplementation((input) =>
      Promise.resolve(
        new URL((input as Request).url).searchParams.has("excludeContentTypes")
          ? json(
              {
                code: "INVALID_REQUEST",
                status: 400,
                title: "Invalid Request",
                type: "https://photon.codes/docs/problems/invalid-request",
                detail: "excludeContentTypes requires resourceId",
              },
              400
            )
          : json({
              items: [{ ...received, content: { type: "message.read" } }],
              nextPageToken: "next.page",
            })
      )
    );

    const page = await adapter.fetchMessages(THREAD, {
      cursor: "previous.page",
      direction: "forward",
    });

    expect(Object.fromEntries(call(0).url.searchParams)).toStrictEqual({
      spaceId: SPACE,
      perspectiveUserId: AGENT,
      pageSize: "50",
      order: "asc",
      pageToken: "previous.page",
    });
    expect(page).toStrictEqual({ messages: [], nextCursor: "next.page" });
  });

  it("asks for at most 200 Messages, the API's largest page", async () => {
    const adapter = await setup();
    fetchMock.mockResolvedValueOnce(
      json({ items: [], nextPageToken: "abc.def" })
    );

    const page = await adapter.fetchMessages(THREAD, { limit: 500 });

    expect(call(0).url.searchParams.get("pageSize")).toBe("200");
    expect(page.nextCursor).toBe("abc.def");
  });

  it("reads the Agent's view of the Space, oldest first", async () => {
    const adapter = await setup();
    const reply: PhotonMessage = {
      ...received,
      id: "pho_msg_00000000000000000000000003",
      status: "delivered",
      sentBy: received.receivedBy as PhotonMessage["sentBy"],
      receivedBy: undefined,
      content: { type: "text", format: "markdown", text: "A **cat**." },
      timestamps: { dispatchedAt: "2026-11-04T10:00:05.000Z" },
    };
    const reaction = {
      ...reply,
      id: "pho_msg_00000000000000000000000004",
      content: { type: "reaction", reaction: "👍" },
    };
    fetchMock
      .mockResolvedValueOnce(
        json({ items: [reaction, reply, received], nextPageToken: "abc.def" })
      )
      .mockResolvedValueOnce(
        json({ id: ATTACHMENT, contentType: "image/jpeg", sizeBytes: 1 })
      );

    const page = await adapter.fetchMessages(THREAD, { limit: 2 });

    const query = call(0).url.searchParams;
    expect(Object.fromEntries(query)).toStrictEqual({
      spaceId: SPACE,
      perspectiveUserId: AGENT,
      pageSize: "2",
      order: "desc",
    });
    expect(page.nextCursor).toBe("abc.def");
    expect(
      page.messages.map((message) => [message.id, message.author.isMe])
    ).toStrictEqual([
      [received.id, false],
      [reply.id, true],
    ]);
  });
});

describe("parseMessage", () => {
  it("uses the user ID when a fallback snapshot has no handle", async () => {
    const adapter = await setup();
    const message = adapter.parseMessage({
      ...received,
      sentBy: {
        id: PEER,
        projectId: PROJECT,
        platform: "future-platform",
        kind: "human",
        details: {},
        metadata: {},
      },
    });

    expect(message.author).toMatchObject({
      userId: PEER,
      userName: PEER,
      fullName: PEER,
      isBot: false,
      isMe: false,
    });
  });

  it("strips Markdown from text, and keeps plain text as sent", async () => {
    const adapter = await setup();
    const markdown = adapter.parseMessage({
      ...received,
      content: { type: "text", format: "markdown", text: "Hello **world**" },
    });
    const plain = adapter.parseMessage({
      ...received,
      content: { type: "text", format: "plain", text: "2*3*4 = 24" },
    });

    expect(markdown.text).toBe("Hello world");
    expect(plain.text).toBe("2*3*4 = 24");
    expect(plain.formatted).toStrictEqual(
      root([paragraph([text("2*3*4 = 24")])])
    );
  });

  it("reads XML text and captions as their plain text", async () => {
    const adapter = await setup();
    const xml = adapter.parseMessage({
      ...received,
      content: {
        type: "text",
        format: "xml",
        text: `<mention handle="+12025550101" user="${AGENT}">@mybot</mention> <effect name="big"><u>check</u></effect> this &amp; reply &lt;3 &#x1F44D; &amp;lt;`,
      },
    });
    const caption = adapter.parseMessage({
      ...received,
      content: {
        type: "attachment",
        attachmentId: ATTACHMENT,
        metadata: { caption: { format: "xml", text: "<u>Look</u>" } },
      },
    });

    const plain = "@mybot check this & reply <3 👍 &lt;";
    expect(xml.text).toBe(plain);
    expect(xml.formatted).toStrictEqual(root([paragraph([text(plain)])]));
    expect(caption.text).toBe("Look");
  });
});

describe("thread IDs", () => {
  it("round-trips and rejects foreign IDs", async () => {
    const adapter = await setup();
    expect(adapter.encodeThreadId(adapter.decodeThreadId(THREAD))).toBe(THREAD);
    expect(adapter.channelIdFromThreadId(THREAD)).toBe(`photon:${SPACE}`);
    expect(() => adapter.decodeThreadId("slack:C1:123")).toThrow(
      "Invalid Photon thread ID: slack:C1:123"
    );
  });

  it("answers mentions of the Chat instance's name", async () => {
    const adapter = await setup();
    expect(adapter.userName).toBe("mybot");
  });
});
