# Pulse Worker

Monitor your projects from your own Cloudflare account, even when your laptop is off. Pulse checks Supabase Auth connectivity and API key validity, Vercel production aliases, running Expo builds, and app versions on the Vietnamese App Store and Google Play. Discord alerts are optional.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/silverit/pulse-worker)

## Set up in the browser

1. Click **Deploy to Cloudflare**, sign in and connect your Git provider. Pick a new Worker name if you already have a Worker with the suggested name.
2. Create a random password of at least 32 ASCII characters in your password manager. Set **PULSE_TOKEN** to this password. Keep it for the dashboard. Never use a Cloudflare API token here.
3. Deploy and copy the HTTPS address ending in `.workers.dev`. If the setup screen did not ask for the secret, open the Worker in Cloudflare, go to **Settings → Variables and Secrets**, add **PULSE_TOKEN** as a **Secret** and deploy the change. Requests fail closed until a valid secret exists.
4. Open [Pulse Cloud](https://kit.ehphuong.dev/pulse/cloud). Connect with your Worker URL and password. Add your sources and optionally a Discord webhook. Local settings are separate.
5. Close the dashboard, wait two check intervals, then reconnect to verify that the timestamps advanced.

[Hướng dẫn tiếng Việt](https://kit.ehphuong.dev/pulse/docs#cloud)

## Data and permissions

Each deployment has one owner. Anyone with the Pulse password has administrative access to that deployment. Use only a Worker you control. Source credentials, Discord URLs, recent samples and history persist in the SQLite-backed Durable Object in your account. Dashboard snapshots omit source keys and webhook URLs. Discord messages include source names and status changes. Use least-privilege provider credentials and a Supabase publishable or anon key.

Rotate the secret in Cloudflare if compromised. To stop monitoring, pause the Worker from the dashboard. To remove the data, reset the Worker from Pulse and delete the Worker in Cloudflare. Your Cloudflare and provider limits and charges apply.

## How monitoring works

Durable Object alarms schedule up to 30 sources. Default intervals are 30 seconds for Supabase, 1 minute for Expo and Vercel, and 10 minutes for stores. Each source accepts 15–86400 seconds. When Apple Lookup returns 401, 403 or 429, that source waits 2, 3, 4 and then progressively more intervals between Lookup attempts. A successful lookup resets the delay. The public listing stays on the normal schedule. App Store failures require three consecutive failed cycles before alerting. Groups and source order are shared across clients. Removing a group keeps its sources. Network latency, retries and provider quotas affect timing. Google Play checks depend on the public listing format. A missing build only means it is no longer running. Check EAS for the final outcome.

Optional signed webhooks trigger an extra check of the corresponding sources. Configure the provider endpoint and matching Worker secret.

| Provider | Endpoint | Signing secret |
| --- | --- | --- |
| Vercel | `/hooks/vercel` | `VERCEL_SECRET` |
| Expo | `/hooks/expo` | `EXPO_SECRET` |

## Local development

Use Node.js 24 and Yarn Classic. Run `yarn install --frozen-lockfile`, then `yarn test` and `yarn verify`. Tests use simulated provider and Discord responses. For local testing copy `.dev.vars.example` to `.dev.vars`, set a private test password, then run `yarn dev`. Never commit credentials.

For a manual deployment, run `yarn wrangler login`, `yarn deploy`, then `yarn wrangler secret put PULSE_TOKEN`.

## Discord channels

Save one default webhook or configure individual destinations in Pulse under Discord settings. Existing single webhooks remain the default. A dedicated destination takes precedence, and an event without either destination is skipped. Use private channels. The dashboard shows which webhooks exist without returning their URLs.

| Channel | Event |
| --- | --- |
| Incidents | A source check fails |
| Uptime | A failed check recovers |
| Deployments | Vercel production revision changes |
| Builds | Running Expo builds change |
| Releases | An App Store or Google Play version changes |

The first successful check establishes a baseline. The disappearance of an Expo build does not establish whether it succeeded. Webhook tests send a real embed only to the selected channel. Test messages do not change saved settings.
