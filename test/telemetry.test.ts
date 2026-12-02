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

import { createPhotonAdapter } from "../src/index";

const PROJECT = "pho_prj_00000000000000000000000001";
const SPACE = "pho_spc_00000000000000000000000001";
const AGENT = "pho_usr_00000000000000000000000001";
const PEER = "pho_usr_00000000000000000000000002";
const INBOUND_ID = "pho_msg_00000000000000000000000001";
const OUTBOUND_ID = "pho_msg_00000000000000000000000009";
const THREAD = `photon:${SPACE}:${AGENT}:direct`;
const KEY = Buffer.alloc(32, 9);

function inboundEvent(id = INBOUND_ID, text = "ping") {
  return {
    id: "pho_evt_00000000000000000000000001",
    type: "message.received",
    apiVersion: "2026-07-01",
    source: "sms.photon",
    timestamp: "2026-11-04T10:00:01.000Z",
    data: {
      projectId: PROJECT,
      object: {
        id,
        projectId: PROJECT,
        platform: "sms",
        status: "received",
        space: {
          id: SPACE,
          kind: "direct",
          platform: "sms",
          participantIds: [AGENT, PEER],
        },
        sentBy: {
          id: PEER,
          handle: "+12025550102",
          kind: "contact",
          platform: "sms",
        },
        receivedBy: {
          id: AGENT,
          handle: "+12025550101",
          kind: "agent",
          platform: "sms",
        },
        content: { type: "text", format: "plain", text },
        createdAt: "2026-11-04T10:00:01.000Z",
        timestamps: { receivedAt: "2026-11-04T10:00:00.000Z" },
      },
    },
  };
}

function signedWebhookRequest(event = inboundEvent()) {
  const body = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", KEY)
    .update(`${event.id}.${timestamp}.${body}`)
    .digest("base64");
  return new Request("https://bot.example/api/webhooks/photon", {
    method: "POST",
    body,
    headers: {
      "webhook-id": event.id,
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${signature}`,
    },
  });
}

describe("OpenTelemetry instrumentation", () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let contextManager: AsyncLocalStorageContextManager;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    contextManager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(contextManager);
    trace.setGlobalTracerProvider(provider);
  });

  afterEach(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
    vi.unstubAllGlobals();
  });

  it("correlates inbound webhook turns, child AI spans, and outbound replies with zero photon.* attributes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(Response.json({ id: OUTBOUND_ID }, { status: 202 }))
      )
    );

    const chat = new Chat({
      userName: "photon",
      adapters: {
        photon: createPhotonAdapter({
          projectId: PROJECT,
          apiKey: "pho_sk_test",
          webhookSecret: `whsec_${KEY.toString("base64")}`,
        }),
      },
      state: createMemoryState(),
      logger: "silent",
    });

    chat.onDirectMessage(async (thread) => {
      await trace
        .getTracer("ai")
        .startActiveSpan("ai.streamText", async (aiSpan) => {
          await Promise.resolve();
          aiSpan.setAttribute("gen_ai.system", "openai");
          aiSpan.end();
        });
      await thread.post("pong");
    });

    const tasks: Promise<unknown>[] = [];
    const response = await chat.webhooks.photon(signedWebhookRequest(), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);

    const spans = exporter.getFinishedSpans();
    const processSpan = spans.find(
      (span) => span.name === "photon.message process"
    );
    const aiSpan = spans.find((span) => span.name === "ai.streamText");
    const sendSpan = spans.find((span) => span.name === "photon.message send");
    const traceId = processSpan?.spanContext().traceId;
    const processSpanId = processSpan?.spanContext().spanId;

    expect(response.status).toBe(200);
    expect([
      aiSpan?.spanContext().traceId,
      sendSpan?.spanContext().traceId,
      aiSpan?.parentSpanContext?.spanId,
      sendSpan?.parentSpanContext?.spanId,
    ]).toStrictEqual([traceId, traceId, processSpanId, processSpanId]);
    expect({
      scope: processSpan?.instrumentationScope.name,
      kind: processSpan?.kind,
      attributes: processSpan?.attributes,
    }).toStrictEqual({
      scope: "@photon-ai/chat-adapter",
      kind: SpanKind.CONSUMER,
      attributes: {
        "messaging.system": "photon",
        "messaging.operation.type": "process",
        "messaging.operation.name": "process",
        "messaging.destination.name": SPACE,
        "gen_ai.conversation.id": SPACE,
        "messaging.message.id": INBOUND_ID,
      },
    });
    expect({
      scope: sendSpan?.instrumentationScope.name,
      kind: sendSpan?.kind,
      attributes: sendSpan?.attributes,
    }).toStrictEqual({
      scope: "@photon-ai/chat-adapter",
      kind: SpanKind.PRODUCER,
      attributes: {
        "messaging.system": "photon",
        "messaging.operation.type": "send",
        "messaging.operation.name": "send",
        "messaging.destination.name": SPACE,
        "messaging.message.id": OUTBOUND_ID,
      },
    });
    expect(
      spans.flatMap((span) =>
        Object.keys(span.attributes).filter((key) => key.startsWith("photon."))
      )
    ).toStrictEqual([]);
  });

  it("correlates websocket gateway turns and outbound replies under one trace", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(Response.json({ id: OUTBOUND_ID }, { status: 202 }))
      )
    );

    const http = createServer();
    const io = new Server(http, {
      path: `/v1/projects/${PROJECT}/events/ws`,
      addTrailingSlash: false,
      transports: ["websocket"],
    });
    io.on("connection", (socket) => {
      socket.on("subscribe", (_input, ack) => {
        ack({ ok: true });
        socket.emit("delivery", inboundEvent(), {
          seq: 1,
          replyExpected: false,
        });
      });
    });
    http.listen(0);
    await once(http, "listening");
    const { port } = http.address() as AddressInfo;

    const chat = new Chat({
      userName: "photon",
      adapters: {
        photon: createPhotonAdapter({
          projectId: PROJECT,
          apiKey: "pho_sk_test",
          baseUrl: `http://localhost:${port}`,
        }),
      },
      state: createMemoryState(),
      logger: "silent",
    });

    let replied = false;
    chat.onDirectMessage(async (thread) => {
      await thread.post("pong");
      replied = true;
    });

    await chat.initialize();
    const controller = new AbortController();
    const tasks: Promise<unknown>[] = [];

    try {
      await chat
        .getAdapter("photon")
        .startGatewayListener(
          { waitUntil: (task) => tasks.push(task) },
          Number.POSITIVE_INFINITY,
          controller.signal
        );
      await vi.waitFor(() => expect(replied).toBeTruthy());
      controller.abort();
      await Promise.all(tasks);
    } finally {
      await io.close();
    }

    const spans = exporter.getFinishedSpans();
    const processSpan = spans.find(
      (span) => span.name === "photon.message process"
    );
    const sendSpan = spans.find((span) => span.name === "photon.message send");
    expect([
      Boolean(processSpan),
      sendSpan?.spanContext().traceId,
      sendSpan?.parentSpanContext?.spanId,
      sendSpan?.attributes["messaging.message.id"],
    ]).toStrictEqual([
      true,
      processSpan?.spanContext().traceId,
      processSpan?.spanContext().spanId,
      OUTBOUND_ID,
    ]);
  });

  it("marks outbound and inbound spans with ERROR status on failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json(
            { code: "UPSTREAM_UNAVAILABLE", detail: "provider down" },
            { status: 503 }
          )
        )
      )
    );

    const adapter = createPhotonAdapter({
      projectId: PROJECT,
      apiKey: "pho_sk_test",
      webhookSecret: `whsec_${KEY.toString("base64")}`,
    });

    await expect(adapter.postMessage(THREAD, "hello")).rejects.toThrow(
      "postMessage failed with 503 UPSTREAM_UNAVAILABLE: provider down"
    );

    const sendSpan = exporter
      .getFinishedSpans()
      .find((span) => span.name === "photon.message send");
    expect({
      code: sendSpan?.status.code,
      destination: sendSpan?.attributes["messaging.destination.name"],
      messageId: sendSpan?.attributes["messaging.message.id"],
    }).toStrictEqual({
      code: SpanStatusCode.ERROR,
      destination: SPACE,
      messageId: undefined,
    });

    exporter.reset();

    const chat = new Chat({
      userName: "photon",
      adapters: { photon: adapter },
      state: createMemoryState(),
      logger: "silent",
    });
    chat.onDirectMessage(() => {
      throw new Error("handler exploded");
    });

    const tasks: Promise<unknown>[] = [];
    await chat.webhooks.photon(signedWebhookRequest(), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);

    const processSpan = exporter
      .getFinishedSpans()
      .find((span) => span.name === "photon.message process");
    expect(processSpan?.status).toStrictEqual({
      code: SpanStatusCode.ERROR,
      message: "handler exploded",
    });
  });

  it("emits no adapter spans when telemetry: false", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(Response.json({ id: OUTBOUND_ID }, { status: 202 }))
      )
    );

    const chat = new Chat({
      userName: "photon",
      adapters: {
        photon: createPhotonAdapter({
          projectId: PROJECT,
          apiKey: "pho_sk_test",
          webhookSecret: `whsec_${KEY.toString("base64")}`,
          telemetry: false,
        }),
      },
      state: createMemoryState(),
      logger: "silent",
    });

    const seen: string[] = [];
    chat.onDirectMessage(async (thread, message) => {
      seen.push(message.text);
      await thread.post("pong");
    });

    const tasks: Promise<unknown>[] = [];
    await chat.webhooks.photon(signedWebhookRequest(), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);

    expect(seen).toStrictEqual(["ping"]);
    expect(exporter.getFinishedSpans()).toStrictEqual([]);
  });

  it("is a pure no-op when no global TracerProvider is registered", async () => {
    trace.disable();
    context.disable();

    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(Response.json({ id: OUTBOUND_ID }, { status: 202 }))
      )
    );

    const chat = new Chat({
      userName: "photon",
      adapters: {
        photon: createPhotonAdapter({
          projectId: PROJECT,
          apiKey: "pho_sk_test",
          webhookSecret: `whsec_${KEY.toString("base64")}`,
        }),
      },
      state: createMemoryState(),
      logger: "silent",
    });

    let activeRecording = false;
    chat.onDirectMessage(async (thread) => {
      activeRecording = trace.getActiveSpan()?.isRecording() ?? false;
      await thread.post("pong");
    });

    const tasks: Promise<unknown>[] = [];
    const response = await chat.webhooks.photon(signedWebhookRequest(), {
      waitUntil: (task) => tasks.push(task),
    });
    await Promise.all(tasks);

    expect(response.status).toBe(200);
    expect(activeRecording).toBeFalsy();
    expect(exporter.getFinishedSpans()).toStrictEqual([]);
  });
});
