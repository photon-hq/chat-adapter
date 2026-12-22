# @photon-ai/chat-adapter

[Chat SDK](https://chat-sdk.dev/docs) adapter for [Photon](https://photon.codes). One adapter reaches every platform a Photon project has connected: iMessage, SMS, WhatsApp, WhatsApp Business, Telegram, and email.

It talks to the [Photon API](https://api.photon.codes) with a project API key and receives messages through a signed Photon webhook or over Photon's websocket.

## Installation

```bash
pnpm add chat @photon-ai/chat-adapter @chat-adapter/state-redis
```

The examples keep Chat SDK's state in Redis: `createRedisState()` reads `REDIS_URL`. Any Chat SDK state adapter works.

## Usage

Choose an API date explicitly. This release supports `2026-07-01`. Pass it as `apiVersion` and select the same date for the project's webhook destination. HTTP calls and websocket subscriptions use that date. A verified webhook with another date returns HTTP 400 with the expected and received dates. A stream mismatch stops the listener without checkpointing the event. If Photon retires the date, the SDK's `ApiVersionRetiredError` carries `supportedVersions`.

```ts
import { createRedisState } from "@chat-adapter/state-redis";
import { createPhotonAdapter } from "@photon-ai/chat-adapter";
import { Chat } from "chat";

export const bot = new Chat({
  userName: "mybot",
  adapters: { photon: createPhotonAdapter({ apiVersion: "2026-07-01" }) },
  state: createRedisState(),
});

bot.onDirectMessage(async (thread, message) => {
  await thread.post(`You said: ${message.text}`);
});

bot.onNewMention(async (thread) => {
  await thread.subscribe();
  await thread.post({ markdown: "Hi, I'm **here**." });
});

bot.onSubscribedMessage(async (thread, message) => {
  await thread.post(`You said: ${message.text}`);
});
```

Route Photon's webhook to the adapter, for example in a Next.js route handler:

```ts
// app/api/webhooks/photon/route.ts
import { after } from "next/server";

import { bot } from "@/lib/bot";

export async function POST(request: Request) {
  return bot.webhooks.photon(request, {
    waitUntil: (task) => after(() => task),
  });
}
```

### Or over the websocket

Without a public URL, receive messages over Photon's websocket instead. `startGatewayListener` connects, reconnects when the connection drops, and saves the last event it handled in your state adapter, so the next connection resumes after it. Use a persistent state adapter, such as Redis, for that to survive a restart.

On a long-running server, listen until shutdown:

```ts
await bot.initialize();
const controller = new AbortController();
process.on("SIGTERM", () => controller.abort());
await bot
  .getAdapter("photon")
  .startGatewayListener({}, Number.POSITIVE_INFINITY, controller.signal);
```

On serverless, start it from a cron job that runs more often than the listener lasts (the default is 3 minutes). Check the cron secret first, so nobody else can start listeners on your API key; Vercel Cron sends `CRON_SECRET` as a bearer token:

```ts
// app/api/photon/gateway/route.ts
import { after } from "next/server";

import { bot } from "@/lib/bot";

export const maxDuration = 800;

export async function GET(request: Request) {
  if (
    request.headers.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`
  ) {
    return new Response("Unauthorized", { status: 401 });
  }
  await bot.initialize();
  return bot
    .getAdapter("photon")
    .startGatewayListener({ waitUntil: (task) => after(() => task) }, 600_000);
}
```

Overlapping listeners are fine: Chat SDK drops a message it has already handled.

## Setup

1. In the [Photon dashboard](https://app.photon.codes), create a project API key (`pho_sk_...`).
2. To receive by webhook, add a webhook destination pointing at your route, with the `message.received` event, and copy its signing secret (`whsec_...`). Also add `message.updated` and `message.deleted` when your project's event catalog lists them; until then, a webhook gets edits, deletions, and reaction removals only where Photon still sends them as `message.received` content. The websocket needs only the API key, and receives every event Photon emits for the project.
3. Set the environment variables:

| Variable | Option | Description |
| --- | --- | --- |
| `PHOTON_PROJECT_ID` | `projectId` | The project's ID. Required. |
| `PHOTON_API_KEY` | `apiKey` | The project API key. Required. |
| `PHOTON_WEBHOOK_SECRET` | `webhookSecret` | The webhook destination's signing secret. Required to receive messages by webhook. |
| `PHOTON_AGENT_USER_ID` | `agentUserId` | The Agent User (`pho_usr_...`) that `openDM` starts conversations from. Required for `openDM`. |
| `PHOTON_API_URL` | `baseUrl` | API origin. Defaults to `https://api.photon.codes`. |

Options passed to `createPhotonAdapter` take precedence over the environment.

The adapter pins the Photon API date it was built for; upgrade the adapter to move to a newer date.

## Example

[`examples/echo.ts`](examples/echo.ts) texts back whatever it receives, over the websocket. Text it from your own phone, not from another line in the same project: Photon reports the sender of a received message as a human even when it is your other line, so `message.author.isBot` is false and the two lines would echo each other until you stop the bot.

```sh
git clone https://github.com/photon-hq/chat-adapter && cd chat-adapter
pnpm install && pnpm build
PHOTON_PROJECT_ID=pho_prj_... PHOTON_API_KEY=pho_sk_... node examples/echo.ts
```

Building and checking the repo (`pnpm build`, `pnpm check`) needs Node 22.22.2 or newer, or 24.15 or newer, and that Node runs the TypeScript file as is. The published package itself runs on Node 22 or newer.

## Threads

A thread is one Photon Space, as seen by one of your project's Agents (the line or account that received the message). Thread IDs look like `photon:<spaceId>:<agentUserId>:<spaceKind>`, so a reply always goes out from the Agent the message arrived on, even from a later invocation. Direct Spaces are DMs: they reach `onDirectMessage`, or count as mentions.

Message authors use the sender's handle, or its user ID when a fallback user snapshot has no handle. `PhotonUser.handle` is optional; code reading the raw payload should use `handle ?? id` too.

## Features

| Chat SDK | Photon |
| --- | --- |
| Receive messages | `message.received`, plus `message.updated` and `message.deleted` (see Setup), by webhook (Standard Webhooks signatures) or websocket |
| `post` | Text (Markdown or plain) and files, uploaded as attachments |
| Streaming | Collected and sent once, complete |
| `delete` | Photon's delete operation, where the platform supports it |
| `addReaction` | `reaction`, where the platform supports it |
| `openDM` | The direct Space between `agentUserId` and the user, created if needed |
| `onReaction` | Inbound `reaction` Messages, and removals (`message.deleted` for a reaction Message, or a `message.delete` of one). Image reactions have no emoji and are skipped |
| `onMessageUpdated` / `onMessageDeleted` | `message.updated` / `message.deleted` for an inbound Message, or inbound `message.update` / `message.delete` content, carrying the original Message's ID |
| `startTyping` | `typing` content; a no-op where the platform has none |
| `fetchMessages` | Space history, paginated |
| `fetchThread` | The Space |
| `markAsRead` | Marks the whole Space read, not one message. Photon offers this on iMessage; elsewhere it may throw `NotImplementedError` |
| Inbound attachments | Name, type, and size, with `fetchData()` to download |

Platforms differ: when one doesn't support an operation, Photon refuses it and the adapter throws Chat SDK's `NotImplementedError`.

Markdown goes to Photon as Markdown, and each platform renders what it can (SMS gets plain text). Raw HTML in Markdown is dropped, because Photon rejects it.

Received Markdown is parsed. iMessage text with a mention, a text effect, or underline arrives as `xml`; the adapter keeps its plain text, without the tags.

## Not supported yet

- `edit`: Photon's public API can't edit a sent message yet, so `editMessage` throws `NotImplementedError`.
- `removeReaction`: Chat SDK names a reaction by the message it's on and its emoji, but Photon removes a reaction by deleting the reaction's own message, which its API can't look up from the reacted message.
- Cards and modals: Photon content has no buttons or other actions, so cards are sent as their fallback text and modals can't open.

## License

Apache-2.0
