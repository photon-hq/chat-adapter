import type { Span } from "@opentelemetry/api";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";

import { NAME } from "./constants";
import type { PhotonMessage } from "./types";

const tracer = () => trace.getTracer("@photon-ai/chat-adapter");

export function traceInbound(
  raw: PhotonMessage,
  run: () => Promise<void>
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
    async (span) => {
      try {
        await run();
      } catch (error) {
        recordSpanError(span, error);
        throw error;
      } finally {
        span.end();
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

function recordSpanError(span: Span, error: unknown): void {
  if (error instanceof Error) {
    span.recordException(error);
  }
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: error instanceof Error ? error.message : String(error),
  });
}
