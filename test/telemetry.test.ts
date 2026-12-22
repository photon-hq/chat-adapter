import { createHmac } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { createMemoryState } from "@chat-adapter/state-memory";
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { Chat } from "chat";
import { Server } from "socket.io";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PhotonMessage } from "../src/index";
import { createPhotonAdapter } from "../src/index";

const PROJECT = "pho_prj_1";
const SPACE = "pho_spc_1";
const AGENT = "pho_usr_1";
const PEER = "pho_usr_2";
const INBOUND_ID = "pho_msg_1";
const OUTBOUND_ID = "pho_msg_9";
const THREAD = `photon:${SPACE}:${AGENT}:direct`;
const KEY = Buffer.alloc(32, 9);

const snapshot = { projectId: PROJECT, details: {}, metadata: {} };
const sender = {
  ...snapshot,
  id: PEER,
  handle: "+12025550102",
  kind: "contact",
  platform: "sms",
};
const inboundEvent = (
  overrides: Partial<PhotonMessage> = {},
  type = "message.received"
) => ({
  id: `pho_evt_${overrides.id ?? INBOUND_ID}`,
  type,
  apiVersion: "2026-07-01",
  source: "sms.photon",
  timestamp: "2026-11-04T10:00:01.000Z",
  data: {
    projectId: PROJECT,
    object: {
      id: INBOUND_ID,
      projectId: PROJECT,
      platform: "sms",
      status: "received",
      space: {
        ...snapshot,
        id: SPACE,
        kind: "direct",
        platform: "sms",
        participantIds: [],
      },
      sentBy: sender,
      receivedBy: {
        ...snapshot,
        id: AGENT,
        handle: "+12025550101",
        kind: "agent",
        platform: "sms",
      },
      content: { type: "text", format: "plain", text: "ping" },
      createdAt: "2026-11-04T10:00:01.000Z",
      updatedAt: "2026-11-04T10:00:01.000Z",
      metadata: {},
      deletedAt: null,
      timestamps: { receivedAt: "2026-11-04T10:00:00.000Z" },
      ...overrides,
    },
  },
});

function signedWebhook(overrides?: Partial<PhotonMessage>, type?: string) {
  const event = inboundEvent(overrides, type);
  const body = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", KEY)
    .update(`${event.id}.${timestamp}.${body}`)
    .digest("base64");
  return new Request("https://bot.example/webhook", {
    method: "POST",
    body,
    headers: {
      "webhook-id": event.id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${sig}`,
    },
  });
}

function createBot(baseUrl?: string, dedupeTtlMs?: number) {
  const adapter = createPhotonAdapter({
    apiVersion: "2026-07-01",
    projectId: PROJECT,
    apiKey: "pho_sk_test",
    webhookSecret: `whsec_${KEY.toString("base64")}`,
    baseUrl,
  });
  const state = createMemoryState();
  const chat = new Chat({
    userName: "photon",
    adapters: { photon: adapter },
    state,
    logger: "silent",
    dedupeTtlMs,
  });
  return { adapter, chat, state };
}

async function deliver(
  chat: Chat,
  overrides?: Partial<PhotonMessage>,
  type?: string
) {
  const tasks: Promise<unknown>[] = [];
  const response = await chat.webhooks.photon(signedWebhook(overrides, type), {
    waitUntil: (task) => tasks.push(task),
  });
  await Promise.all(tasks);
  return response;
}

describe("OpenTelemetry instrumentation", () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    context.setGlobalContextManager(
      new AsyncLocalStorageContextManager().enable()
    );
    trace.setGlobalTracerProvider(provider);
    vi.stubGlobal(
      "fetch",
      vi.fn((request: Request) =>
        Promise.resolve(
          request.method === "DELETE"
            ? new Response(null, { status: 202 })
            : Response.json(
                { id: OUTBOUND_ID, content: { type: "text", text: "pong" } },
                { status: 202 }
              )
        )
      )
    );
  });

  afterEach(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
    vi.unstubAllGlobals();
  });

  it("correlates inbound webhook turns, child AI spans, and outbound replies with zero photon.* attributes", async () => {
    const { chat } = createBot();
    chat.onDirectMessage(async (thread) => {
      await trace
        .getTracer("ai")
        .startActiveSpan("ai.streamText", async (s) => {
          await Promise.resolve();
          s.end();
        });
      await thread.post("pong");
    });

    await deliver(chat);

    const spans = exporter.getFinishedSpans();
    const [aiSpan, sendSpan, processSpan] = spans;
    const { traceId, spanId } = processSpan?.spanContext() ?? {};

    expect([
      aiSpan?.spanContext().traceId,
      sendSpan?.spanContext().traceId,
      aiSpan?.parentSpanContext?.spanId,
      sendSpan?.parentSpanContext?.spanId,
    ]).toStrictEqual([traceId, traceId, spanId, spanId]);
    expect([
      processSpan?.instrumentationScope.name,
      processSpan?.kind,
      processSpan?.attributes,
    ]).toStrictEqual([
      "@photon-ai/chat-adapter",
      SpanKind.CONSUMER,
      {
        "messaging.system": "photon",
        "messaging.operation.type": "process",
        "messaging.operation.name": "process",
        "messaging.destination.name": SPACE,
        "gen_ai.conversation.id": SPACE,
        "messaging.message.id": INBOUND_ID,
        "user.id": PEER,
      },
    ]);
    expect([
      sendSpan?.instrumentationScope.name,
      sendSpan?.kind,
      sendSpan?.attributes,
    ]).toStrictEqual([
      "@photon-ai/chat-adapter",
      SpanKind.PRODUCER,
      {
        "messaging.system": "photon",
        "messaging.operation.type": "send",
        "messaging.operation.name": "send",
        "messaging.destination.name": SPACE,
        "messaging.message.id": OUTBOUND_ID,
      },
    ]);
    expect(
      spans.flatMap((s) =>
        Object.keys(s.attributes).filter((k) => k.startsWith("photon."))
      )
    ).toStrictEqual([]);
  });

  it("records one process span when the same Message is delivered twice", async () => {
    const { chat } = createBot();
    let handled = 0;
    chat.onDirectMessage(() => {
      handled += 1;
    });

    await deliver(chat);
    await deliver(chat);

    expect(handled).toBe(1);
    expect(exporter.getFinishedSpans().map((s) => s.name)).toStrictEqual([
      "photon.message process",
    ]);
  });

  it("claims the Chat SDK's dedupe key with its configured TTL", async () => {
    const { chat, state } = createBot(undefined, 1234);
    await chat.initialize();
    const claim = vi.spyOn(state, "setIfNotExists");
    chat.onDirectMessage(() => {});

    await deliver(chat);

    expect(claim).toHaveBeenCalledWith(
      `dedupe:photon:${INBOUND_ID}`,
      true,
      1234
    );
  });

  it("skips a Message the Chat SDK already claimed", async () => {
    const { chat, state } = createBot();
    await chat.initialize();
    await state.setIfNotExists(`dedupe:photon:${INBOUND_ID}`, true);
    let handled = false;
    chat.onDirectMessage(() => {
      handled = true;
    });

    await deliver(chat);

    expect(handled).toBeFalsy();
    expect(exporter.getFinishedSpans()).toStrictEqual([]);
  });

  it("propagates a failed claim only when propagateHandlerErrors is set", async () => {
    const { chat, state } = createBot();
    await chat.initialize();
    vi.spyOn(state, "setIfNotExists").mockRejectedValue(
      new Error("state-down")
    );
    const settle = async (propagateHandlerErrors: boolean) => {
      const tasks: Promise<unknown>[] = [];
      await chat.webhooks.photon(signedWebhook(), {
        propagateHandlerErrors,
        waitUntil: (task) => tasks.push(task),
      });
      return Promise.allSettled(tasks);
    };

    const propagated = await settle(true);
    const tracked = await settle(false);

    expect(propagated.map((r) => r.status)).toStrictEqual(["rejected"]);
    expect(tracked.map((r) => r.status)).toStrictEqual(["fulfilled"]);
    expect(exporter.getFinishedSpans()).toStrictEqual([]);
  });

  it("leaves dedupe off when the caller passes deduplicate: false", async () => {
    const { chat } = createBot();
    let handled = 0;
    chat.onDirectMessage(() => {
      handled += 1;
    });
    const redeliver = async () => {
      const tasks: Promise<unknown>[] = [];
      await chat.webhooks.photon(signedWebhook(), {
        deduplicate: false,
        waitUntil: (task) => tasks.push(task),
      });
      await Promise.all(tasks);
    };

    await redeliver();
    await redeliver();

    expect(handled).toBe(2);
  });

  it("rejects the one registered task when a handler fails and propagateHandlerErrors is set", async () => {
    const { chat } = createBot();
    chat.onDirectMessage(() => {
      throw new Error("handler-failed");
    });
    const tasks: Promise<unknown>[] = [];

    await chat.webhooks.photon(signedWebhook(), {
      propagateHandlerErrors: true,
      waitUntil: (task) => tasks.push(task),
    });
    const settled = await Promise.allSettled(tasks);

    expect(settled.map((r) => r.status)).toStrictEqual(["rejected"]);
    expect(exporter.getFinishedSpans().map((s) => s.status.code)).toStrictEqual(
      [SpanStatusCode.ERROR]
    );
  });

  it("ends the inbound span after async handler work even without options.waitUntil", async () => {
    const { chat } = createBot();
    const controller = new AbortController();
    let entered = false;
    chat.onDirectMessage(async (thread) => {
      entered = true;
      await once(controller.signal, "abort");
      await thread.post("delayed");
    });

    await chat.webhooks.photon(signedWebhook());
    await vi.waitFor(() => expect(entered).toBeTruthy());
    expect(exporter.getFinishedSpans()).toStrictEqual([]);

    controller.abort();
    await vi.waitFor(() =>
      expect(exporter.getFinishedSpans().map((s) => s.name)).toStrictEqual([
        "photon.message send",
        "photon.message process",
      ])
    );
  });

  it("correlates websocket gateway turns and outbound replies under one trace", async () => {
    const http = createServer();
    const io = new Server(http, {
      path: `/v1/projects/${PROJECT}/events/ws`,
      addTrailingSlash: false,
      transports: ["websocket"],
    });
    io.on("connection", (s) =>
      s.on("subscribe", (_in, ack) => {
        ack({ ok: true, apiVersion: "2026-07-01" });
        s.emit("delivery", inboundEvent(), { seq: 1 });
      })
    );
    http.listen(0);
    await once(http, "listening");

    const { adapter, chat } = createBot(
      `http://localhost:${(http.address() as AddressInfo).port}`
    );
    let replied = false;
    chat.onDirectMessage(async (thread) => {
      await thread.post("pong");
      replied = true;
    });
    await chat.initialize();

    const controller = new AbortController();
    const tasks: Promise<unknown>[] = [];
    try {
      await adapter.startGatewayListener(
        { waitUntil: (t) => tasks.push(t) },
        Number.POSITIVE_INFINITY,
        controller.signal
      );
      await vi.waitFor(() => expect(replied).toBeTruthy());
      controller.abort();
      await Promise.all(tasks);
    } finally {
      await io.close();
    }

    const [sendSpan, processSpan] = exporter.getFinishedSpans();
    expect([
      sendSpan?.spanContext().traceId,
      sendSpan?.parentSpanContext?.spanId,
      sendSpan?.attributes["messaging.message.id"],
    ]).toStrictEqual([
      processSpan?.spanContext().traceId,
      processSpan?.spanContext().spanId,
      OUTBOUND_ID,
    ]);
  });

  it("records one process span when the websocket replays a Message", async () => {
    const http = createServer();
    const io = new Server(http, {
      path: `/v1/projects/${PROJECT}/events/ws`,
      addTrailingSlash: false,
      transports: ["websocket"],
    });
    io.on("connection", (s) =>
      s.on("subscribe", (_in, ack) => {
        ack({ ok: true, apiVersion: "2026-07-01" });
        s.emit("delivery", inboundEvent(), { seq: 1 });
        s.emit("delivery", inboundEvent(), { seq: 2 });
      })
    );
    http.listen(0);
    await once(http, "listening");

    const { adapter, chat, state } = createBot(
      `http://localhost:${(http.address() as AddressInfo).port}`
    );
    const saveCursor = vi.spyOn(state, "set");
    let handled = 0;
    chat.onDirectMessage(() => {
      handled += 1;
    });
    await chat.initialize();

    const controller = new AbortController();
    const tasks: Promise<unknown>[] = [];
    try {
      await adapter.startGatewayListener(
        { waitUntil: (t) => tasks.push(t) },
        Number.POSITIVE_INFINITY,
        controller.signal
      );
      await vi.waitFor(() =>
        expect(saveCursor).toHaveBeenCalledWith(expect.any(String), 2)
      );
      controller.abort();
      await Promise.all(tasks);
    } finally {
      await io.close();
    }
    expect(handled).toBe(1);
    expect(exporter.getFinishedSpans().map((s) => s.name)).toStrictEqual([
      "photon.message process",
    ]);
  });

  it("marks outbound and inbound spans with ERROR status on failure", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(Response.json({ detail: "down" }, { status: 503 }))
    );

    const { adapter, chat } = createBot();
    await expect(adapter.postMessage(THREAD, "hello")).rejects.toThrow("503");
    const [sendSpan] = exporter.getFinishedSpans();
    expect([
      sendSpan?.status.code,
      sendSpan?.attributes["messaging.message.id"],
    ]).toStrictEqual([SpanStatusCode.ERROR, undefined]);

    exporter.reset();
    chat.onDirectMessage(() => {
      throw new Error("handler exploded");
    });
    await deliver(chat);

    const [processSpan] = exporter.getFinishedSpans();
    expect(processSpan?.status).toStrictEqual({
      code: SpanStatusCode.ERROR,
      message: "handler exploded",
    });
  });

  it("emits zero spans for edits, deletes, and reactions in either direction", async () => {
    const { adapter, chat } = createBot();
    await chat.initialize();
    await expect(
      adapter.editMessage(THREAD, OUTBOUND_ID, "edited")
    ).rejects.toThrow("can't edit a sent Message");
    await adapter.deleteMessage(THREAD, OUTBOUND_ID);
    await adapter.addReaction(THREAD, OUTBOUND_ID, "thumbs_up");

    await Promise.all([
      deliver(chat, {
        id: "pho_msg_2",
        parentMessageId: INBOUND_ID,
        content: { type: "reaction", reaction: "👍" },
      }),
      ...[
        { type: "message.update", content: { type: "text", text: "fixed" } },
        { type: "message.delete" },
      ].map((content, index) =>
        deliver(chat, {
          id: `pho_msg_${index + 5}`,
          parentMessageId: INBOUND_ID,
          content,
        })
      ),
      deliver(
        chat,
        {
          id: "pho_msg_3",
          content: { type: "text", format: "plain", text: "fixed" },
          updatedAt: "2026-11-04T10:05:00.000Z",
        },
        "message.updated"
      ),
      deliver(
        chat,
        { id: "pho_msg_4", deletedAt: "2026-11-04T10:05:00.000Z" },
        "message.deleted"
      ),
    ]);

    expect(exporter.getFinishedSpans()).toStrictEqual([]);
  });

  it("omits user.id when inbound sender is not a contact with an id", async () => {
    const { chat } = createBot();
    await chat.initialize();

    await deliver(chat, {
      id: "pho_msg_agent",
      sentBy: { ...sender, kind: "agent" },
    });
    await deliver(chat, {
      id: "pho_msg_empty",
      sentBy: { ...sender, id: "" },
    });

    expect(
      exporter.getFinishedSpans().map((s) => s.attributes["user.id"])
    ).toStrictEqual([undefined, undefined]);
  });

  it("is a pure no-op when no global TracerProvider is registered", async () => {
    trace.disable();
    context.disable();

    const { chat } = createBot();
    let activeRecording = false;
    chat.onDirectMessage(async (thread) => {
      activeRecording = trace.getActiveSpan()?.isRecording() ?? false;
      await thread.post("pong");
    });

    const response = await deliver(chat);
    expect([
      response.status,
      activeRecording,
      exporter.getFinishedSpans(),
    ]).toStrictEqual([200, false, []]);
  });
});
