# Relay

Forward new Slack messages within one workspace using Slack Events and a Vercel Node function. The UI is static HTML, CSS and vanilla JS. The only runtime dependency is `@vercel/functions` for background work after acknowledgement.

## Existing bot token (no Slack sign-in)

Use this mode if you have permission to use an installed workspace bot. The token alone cannot enable event delivery. The bot must belong to both channels. Use an authorized non-rotating bot token.

1. Import this repo into Vercel as **Other**, Node 24, root directory, no build command, output directory `public`. Set the following production environment variables and redeploy.
   - `SLACK_BOT_TOKEN` — bot token, stored as sensitive.
   - `SLACK_SIGNING_SECRET` — signing secret from the same Slack app's Basic Information, stored as sensitive.
   - `SLACK_ROUTES` — a JSON array, replacing both placeholders below with channel IDs. Each source/destination pair is unique. Add more objects for more routes, or set `active` to false to pause. An empty array stops forwarding.

```json
[{"source":"SOURCE_CHANNEL_ID","destination":"DESTINATION_CHANNEL_ID","active":true}]
```

2. Ask the Slack app manager to enable Event Subscriptions once at `https://YOUR-PRODUCTION-HOST/api/slack?action=events`. Subscribe to **message.channels** for public channels and **message.groups** for private ones. The bot needs **chat:write** and **channels:history** or **groups:history** for both source and destination channel types. Add **files:read** for file details. Reinstall if scopes changed. Invite the bot to both channels. An existing app has only one Events URL. Coordinate before replacing another integration.
3. Forwarding runs with the browser closed. Update `SLACK_ROUTES` in Vercel and redeploy to change rules. The public dashboard can prepare JSON locally from channel IDs. It cannot see deployed settings or logs. Do not paste credentials into channel fields.
4. Optionally set a separate random `RELAY_DASHBOARD_KEY` (at least 32 random bytes encoded as hex) and redeploy to unlock private workspace information and logs. Enter only that key in **Unlock dashboard**. It stays in page memory until reload. Add **channels:read** and **groups:read** for channel suggestions. Unlock before editing to load the workspace draft. Browser drafts may differ from deployed rules. Check all routes before replacing the JSON.

Bot mode takes priority whenever SLACK_BOT_TOKEN is set. OAuth client variables and the encrypted URL workflow below are unnecessary in this mode. Use the live acceptance check below with Vercel redeployment in place of changing URLs.

## Alternative deployment with OAuth

1. Create an internal app **From scratch** at [Slack apps](https://api.slack.com/apps). Choose the target workspace. Use one app per workspace and leave token rotation off. Have a workspace admin or owner perform the installation.
2. Import this repository into Vercel. Select **Other**, Node 24, the repository root, no build command and `public` as the output directory. Copy **Client ID**, **Client Secret** and **Signing Secret** from Slack → Basic Information → App Credentials into the corresponding Vercel server variables `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET`. Mark secrets sensitive. Deploy or redeploy after changing them. Keep the production origin stable and ensure Slack can reach the callback and events endpoints without a Vercel login.
3. Under **OAuth & Permissions → Redirect URLs** add `https://YOUR-PRODUCTION-HOST/api/slack?action=callback` and save. Use that same origin when opening the dashboard. The function derives its redirect URL from the request host.
4. Add these **Bot Token Scopes** under OAuth & Permissions.

   | Scopes | Purpose |
   |---|---|
   | channels:read, groups:read | List joined public and private channels |
   | channels:history, groups:history | Receive messages and check recent destination history |
   | chat:write | Post to joined channels |
   | users:read | Check workspace admin or owner role |
   | files:read | Read shared file information |

5. Under **Event Subscriptions**, enable events. Initially use `https://YOUR-PRODUCTION-HOST/api/slack?action=events` to complete Slack's signed URL challenge. Under **Subscribe to bot events** add `message.channels` and `message.groups`. Save. The initial URL accepts verification only. Reinstall after scope changes.
6. Open the deployment, click **Connect to Slack** and authorize. In Slack, use `/invite @YourBotName` in each source and destination, including private channels. Reload Relay. Only joined channels appear. Check destination membership carefully before copying private information.
7. Add routes, then **Copy Events URL**. Replace the entire Request URL in Event Subscriptions, wait for verification, and **Save Changes**. Click **I saved it in Slack** in Relay to record the confirmation. Repeat after every edit, pause, enable, deletion or reinstallation. To stop immediately, disable Event Subscriptions in Slack.

## Live acceptance check

Using approved test channels, send one uniquely identifiable human message in the source. Check for one copy per enabled destination with the original sender, formatting and links. Send a threaded reply and check the original thread link. Refresh logs. Pause one destination, repeat the URL publication step, then send another message and verify that only enabled destinations receive it. Inspect Vercel function logs for errors. Never paste tokens or generated URLs into issues.

## How the OAuth configuration works and shared delivery limits

- Browser localStorage holds workspace-specific drafts and the last manually confirmed rules. The active count reflects that confirmation. Clearing storage loses the editable copy. Browsers do not sync and a new publication replaces the entire configuration.
- OAuth uses a short-lived state cookie and a 24-hour HttpOnly session. The server validates channel IDs and seals enabled pairs, workspace, bot ID and bot token with AES-256-GCM using a key derived from the client secret. The opaque URL in Slack's app settings travels with every signed webhook. The browser never gets a plaintext bot token. Closing the browser or expiring the session does not stop delivery. No filesystem writes, database, external storage service or message polling are needed.
- Treat the URL as sensitive. It can appear in request logs. Restrict deployment and Slack app administration. Old URLs remain cryptographically valid until token revocation or client secret rotation, but requests still require fresh Slack signatures. Changing the client secret invalidates sessions and URLs. Reconnect and publish again. Up to 40 rules are supported, subject to URL length limits imposed by Slack and the host.
- Designed for low-volume internal workspaces. Each event is acknowledged before background delivery. A ten-minute per-instance cache and the bot's metadata on the last 50 destination messages suppress duplicates. Concurrent cold starts, deleted messages and large bursts can still produce duplicates. Rate limits use Retry-After with two bounded retries. Long delays, history lookup failures and timeouts can lose deliveries. There is no durable queue or exactly-once guarantee.
- Sender mentions and Slack text formatting are preserved where possible. Links to files and selected attachment fields are copied. File access remains subject to Slack permissions. Thread replies become standalone posts with a link. Bot messages, edits and deletions are skipped. Destination message metadata includes source IDs and timestamps.
- Refresh reads recent posted message metadata plus transient results from the current function instance. The counter covers successful entries in the latest 100 results. Failed attempts may only be visible in Vercel logs. No message bodies are written to application logs.

## Local development

Run `npm ci`, `npm test` and `npm run dev` using Node 24. Open the local server on port 3000. The test starts a real HTTP handler with an intercepted Slack API and temporary test keys. It makes no workspace changes. Without credentials, the UI loads and the API reports missing configuration. For real OAuth and Events use the public HTTPS deployment. No secrets belong in public files.
