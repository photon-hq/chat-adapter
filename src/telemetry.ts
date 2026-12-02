import type { Span } from "@opentelemetry/api";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { WebhookOptions } from "chat";

import { NAME } from "./constants";

const TRACER_SCOPE = "@photon-ai/chat-adapter";

export function traceInbound(
  enabled: boolean,
  spaceId: string | undefined,
  messageId: string | undefined,
  options: WebhookOptions | undefined,
  run: (options?: WebhookOptions) => Promise<void> | void
): void {
  if (!enabled) {
    run(options);
    return;
  }
  trace.getTracer(TRACER_SCOPE).startActiveSpan(
    "photon.message process",
    {
      kind: SpanKind.CONSUMER,
      attributes: {
        "messaging.system": NAME,
        "messaging.operation.type": "process",
        "messaging.operation.name": "process",
        ...(spaceId
          ? {
              "messaging.destination.name": spaceId,
              "gen_ai.conversation.id": spaceId,
            }
          : {}),
        ...(messageId ? { "messaging.message.id": messageId } : {}),
      },
    },
    (span) => {
      const state: { finalized?: Promise<void> } = {};
      const waitUntil = options?.waitUntil;
      const tracedOptions = waitUntil
        ? {
            ...options,
            waitUntil: (task: Promise<unknown>) => {
              waitUntil(awaitWithFinalizer(task, state));
            },
          }
        : options;

      let result: Promise<void> | void;
      try {
        result = run(tracedOptions);
      } catch (error) {
        recordSpanError(span, error);
        span.end();
        throw error;
      }

      if (!result) {
        span.end();
        return;
      }
      state.finalized = settleInbound(span, result);
    }
  );
}

export function traceOutbound<T extends { id: string }>(
  enabled: boolean,
  spaceId: string | undefined,
  run: () => Promise<T>
): Promise<T> {
  if (!enabled) {
    return run();
  }
  return trace.getTracer(TRACER_SCOPE).startActiveSpan(
    "photon.message send",
    {
      kind: SpanKind.PRODUCER,
      attributes: {
        "messaging.system": NAME,
        "messaging.operation.type": "send",
        "messaging.operation.name": "send",
        ...(spaceId ? { "messaging.destination.name": spaceId } : {}),
      },
    },
    async (span) => {
      try {
        const sent = await run();
        if (sent.id) {
          span.setAttribute("messaging.message.id", sent.id);
        }
        return sent;
      } catch (error) {
        recordSpanError(span, error);
        throw error;
      } finally {
        span.end();
      }
    }
  );
}

async function settleInbound(span: Span, result: Promise<void>): Promise<void> {
  try {
    await result;
  } catch (error) {
    recordSpanError(span, error);
  } finally {
    span.end();
  }
}

async function awaitWithFinalizer(
  task: Promise<unknown>,
  state: { finalized?: Promise<void> }
): Promise<unknown> {
  try {
    return await task;
  } finally {
    await state.finalized;
  }
}

function recordSpanError(span: Span, error: unknown): void {
  if (error instanceof Error) {
    span.recordException(error);
    span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
    return;
  }
  span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
}
