import type { Span } from "@opentelemetry/api";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { WebhookOptions } from "chat";

import { NAME } from "./constants";
import type { PhotonMessage } from "./types";

const tracer = () => trace.getTracer("@photon-ai/chat-adapter");

export function traceInbound(
  raw: PhotonMessage,
  options: WebhookOptions | undefined,
  run: (options?: WebhookOptions) => Promise<void> | void
): Promise<void> {
  return tracer().startActiveSpan(
    "photon.message process",
    {
      kind: SpanKind.CONSUMER,
      attributes: {
        "messaging.system": NAME,
        "messaging.operation.type": "process",
        "messaging.operation.name": "process",
        "messaging.destination.name": raw.space.id,
        "gen_ai.conversation.id": raw.space.id,
        "messaging.message.id": raw.id,
        ...(raw.sentBy?.kind === "contact" && raw.sentBy.id
          ? { "user.id": raw.sentBy.id }
          : {}),
      },
    },
    (span) => {
      let settled = Promise.resolve();
      const tracedOptions = options?.waitUntil
        ? {
            ...options,
            waitUntil: (task: Promise<unknown>) =>
              options.waitUntil?.(task.finally(() => settled)),
          }
        : options;

      try {
        const result = run(tracedOptions);
        if (!result) {
          span.end();
          return settled;
        }
        settled = finishInbound(span, result);
        return settled;
      } catch (error) {
        recordSpanError(span, error);
        span.end();
        throw error;
      }
    }
  );
}

export function traceOutbound<T extends { id: string }>(
  spaceId: string,
  run: () => Promise<T>
): Promise<T> {
  return tracer().startActiveSpan(
    "photon.message send",
    {
      kind: SpanKind.PRODUCER,
      attributes: {
        "messaging.system": NAME,
        "messaging.operation.type": "send",
        "messaging.operation.name": "send",
        "messaging.destination.name": spaceId,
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

async function finishInbound(span: Span, task: Promise<void>): Promise<void> {
  try {
    await task;
  } catch (error) {
    recordSpanError(span, error);
  } finally {
    span.end();
  }
}

function recordSpanError(span: Span, error: unknown): void {
  if (error instanceof Error) {
    span.recordException(error);
  }
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: error instanceof Error ? error.message : String(error),
  });
}
