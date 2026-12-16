import { AdapterError } from "@chat-adapter/shared";
import { ApiError, ApiVersionError } from "@photon-ai/api";
import { Photon } from "@photon-ai/api/2026-07-01";
import type { Attachment } from "@photon-ai/api/2026-07-01";
import type { FileUpload } from "chat";
import { NotImplementedError } from "chat";
import { lookup } from "mime-types";

import { NAME } from "./constants";

export interface PhotonApiOptions {
  apiKey: string;
  /** API origin, without a trailing slash. */
  baseUrl: string;
  projectId: string;
}

/** Calls one project's Photon API, turning its errors into Chat SDK errors. */
export class PhotonClient {
  readonly options: PhotonApiOptions;
  private readonly photon: Photon;

  constructor(options: PhotonApiOptions) {
    this.options = options;
    this.photon = new Photon({
      baseUrl: options.baseUrl,
      // Looked up per call, so a fetch patched in after construction (tracing, mocks) still applies.
      fetch: (input, init) => fetch(input, init),
      headers: { authorization: `Bearer ${options.apiKey}` },
      // The adapter records its own spans; the SDK's would add a second send span to each post and one to every edit, delete and reaction.
      telemetry: false,
      // One limit covers every call, and an attempt includes its upload or download.
      timeoutMs: 120_000,
    });
  }

  /** Runs one SDK call on the project and returns the response as the API sent it. */
  async call<T>(
    feature: string,
    run: (projects: Photon["projects"], projectId: string) => Promise<unknown>
  ): Promise<T> {
    try {
      return unwrap(
        await run(this.photon.projects, this.options.projectId)
      ) as T;
    } catch (error) {
      // The SDK raises a rejected API date as an ApiVersionError caused by the API's answer.
      const failure = error instanceof ApiVersionError ? error.cause : error;
      if (!(failure instanceof ApiError)) {
        throw error;
      }
      const problem = (failure.body ?? {}) as {
        code?: string;
        detail?: string;
        title?: string;
      };
      const detail = problem.detail ?? problem.title ?? failure.message;
      if (
        problem.code === "UNSUPPORTED_CONTENT" ||
        problem.code === "OPERATION_UNAVAILABLE"
      ) {
        throw new NotImplementedError(`${feature}: ${detail}`, feature);
      }
      throw new AdapterError(
        `${feature} failed with ${failure.status}${problem.code ? ` ${problem.code}` : ""}: ${detail}`,
        NAME,
        problem.code
      );
    }
  }

  /** Uploads a file and returns its attachment ID. */
  async upload(file: FileUpload): Promise<string> {
    const type = (
      file.mimeType ||
      lookup(file.filename) ||
      "application/octet-stream"
    )
      .split(";")[0]
      ?.trim();
    const attachment = await this.call<Attachment>(
      "postMessage",
      (projects, projectId) =>
        projects.uploadAttachment({
          path: { projectId },
          body: new File([file.data as BlobPart], file.filename, { type }),
        })
    );
    return attachment.id;
  }

  async download(attachmentId: string): Promise<Buffer> {
    const content = await this.call<Blob>(
      "fetchAttachment",
      (projects, projectId) =>
        projects.downloadAttachment({ path: { projectId, attachmentId } })
    );
    return Buffer.from(await content.arrayBuffer());
  }
}

// The SDK wraps an object from a platform it does not know as { platform: "UNKNOWN", raw }.
// shortcut: also unwraps user metadata that is exactly that shape, drop when the SDK can return undecoded bodies.
function unwrap(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(unwrap);
  }
  if (typeof value !== "object" || value === null || value instanceof Blob) {
    return value;
  }
  const { platform, raw } = value as Record<string, unknown>;
  return platform === "UNKNOWN" && raw && Object.keys(value).length === 2
    ? unwrap(raw)
    : Object.fromEntries(
        Object.entries(value).map(([key, member]) => [key, unwrap(member)])
      );
}
