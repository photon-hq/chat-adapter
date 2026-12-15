import {
  EventDecodeError,
  verifyWebhook,
  WebhookVerificationError,
} from "@photon-ai/api";

/**
 * Verifies a Standard Webhooks signature over the exact request bytes. Returns
 * the signed `webhook-id` when a `v1` signature matches and the timestamp is
 * within five minutes, otherwise `undefined`. Throws a `TypeError` when
 * `secret` is not a `whsec_<base64>` signing secret.
 */
export function verifyWebhookSignature(
  body: Uint8Array,
  headers: Headers,
  secret: string
): string | undefined {
  try {
    verifyWebhook(body, headers, { secret });
  } catch (error) {
    if (error instanceof WebhookVerificationError) {
      return;
    }
    // Thrown only after the signature verified, for a body that isn't a JSON event; the caller answers that itself.
    if (!(error instanceof EventDecodeError)) {
      throw error;
    }
  }
  return headers.get("webhook-id") ?? undefined;
}
