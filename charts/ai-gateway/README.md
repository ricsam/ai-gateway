# AI Gateway Helm chart

Deploys the OpenAI-compatible AI Gateway for AWS Bedrock and Google Vertex AI, an optional single-node TimescaleDB, a migration Job, Service, and optional Ingress.

## Published repository

```bash
helm repo add ai-gateway https://ricsam.github.io/ai-gateway
helm repo update
helm search repo ai-gateway/ai-gateway
```

## Pre-built image

The chart pins the public multi-platform image containing this release's application changes:

```text
ghcr.io/ricsam/ai-gateway:sha-739a72c5f503e3fa81e7d8d4f59be8ce0b280e83
```

Every image publish creates an immutable `sha-<full-commit-sha>` tag. Git tags pushed directly to GitHub are published with the same name. Override `image.tag` only to select another build; chart `appVersion` identifies its default application build.

## Install

Create a Secret containing `DATABASE_URL`, `BETTER_AUTH_SECRET`, and `SETTINGS_ENCRYPTION_KEY`, then run:

```bash
helm upgrade --install ai-gateway ai-gateway/ai-gateway \
  --namespace ai-gateway --create-namespace \
  --set config.baseUrl=https://gateway.example.com \
  --set secrets.existingSecret=ai-gateway-secrets
```

See the Mintlify deployment guide in `docs/deployment/helm.mdx` for Ingress, image pinning, bundled TimescaleDB, storage, and publication details.

## Manage the gateway with kubectl

The image includes `aigctl`, the management CLI. Run it in the gateway pod:

```bash
kubectl -n ai-gateway exec -it deploy/ai-gateway-ai-gateway -- aigctl --help
kubectl -n ai-gateway exec -it deploy/ai-gateway-ai-gateway -- aigctl setup init --username admin --email admin@example.com
```

Inside the container aigctl uses the pod's own database access, so anyone allowed to exec into the gateway's pods can administer it. See [Management CLI](https://github.com/ricsam/ai-gateway/blob/main/docs/administration/cli.mdx).

## Upgrading to 0.1.30

This release adds no database migration and no settings; upgrading from 0.1.25 or later needs no special steps. From 0.1.22 through 0.1.24, the pre-upgrade migration Job also applies the 0.1.25 migration `0010_self_healing_credit_aggregates`, and from 0.1.19 through 0.1.21 the 0.1.22 migration `0009_vertex_ai` too, both described below, and the notes for earlier releases still apply.

- **`tool_choice: "none"` works in conversations with tool calls.** On Bedrock models, such a Chat Completion failed with `400` and `The toolConfig field must be defined when using toolUse and toolResult content blocks.` Clients send it when they need an answer in text, for example to compact a long conversation into a summary. Now Claude (Claude 4 and later) gets the conversation's tools and is told not to call one. It can read the prompt cache that the conversation's other requests wrote, and gets its earlier reasoning back. See [Answers without a tool call](https://github.com/ricsam/ai-gateway/blob/main/docs/tool-calling.mdx#answers-without-a-tool-call).
- **Conversations with tool calls work without `tools`.** They failed with the same error. The gateway now defines the called tools by their names, and Claude can't call them.
- **`none` counts the tools as input on Claude.** Until now, the gateway left the tools out of every request with `none`. Claude now gets them in a conversation without tool calls too, so that such a request can read the same prompt cache.
- **Other Bedrock models can still call a tool** in a conversation with tool calls: Bedrock requires the definitions there, and has no setting that forbids calls. In a conversation without tool calls, `none` leaves the tools out as before. Gemini on Vertex AI and the native Bedrock endpoints are unchanged.
- **Functions without `parameters`** get an empty schema, because Bedrock requires one.

## Upgrading to 0.1.29

This release adds no database migration and no settings; upgrading from 0.1.25 or later needs no special steps. From 0.1.22 through 0.1.24, the pre-upgrade migration Job also applies the 0.1.25 migration `0010_self_healing_credit_aggregates`, and from 0.1.19 through 0.1.21 the 0.1.22 migration `0009_vertex_ai` too, both described below, and the notes for earlier releases still apply.

- **Users whose email was never verified can sign in through OIDC again.** With **Link existing users by email** on, the first sign-in of such a user has failed with `account_not_linked` since 0.1.19, which moved to Better Auth 1.7. That affected users imported into the database, which get `email_verified = false`, and users created through a provider that sends no `email_verified` claim, such as Microsoft Entra ID. Now they are linked on their first sign-in. If you worked around it with `UPDATE "user" SET email_verified = true`, that is no longer needed.
- **Check the emails before you turn the option on.** The email match alone decides which account a sign-in reaches, so make sure that each existing user's email belongs to that person. Nothing changes where the option is off or more than one OIDC provider is enabled: nobody is linked by email there. See [Authentication](https://github.com/ricsam/ai-gateway/blob/main/docs/administration/authentication.mdx).

## Upgrading to 0.1.28

This release adds no database migration; upgrading from 0.1.25 or later needs no special steps. From 0.1.22 through 0.1.24, the pre-upgrade migration Job also applies the 0.1.25 migration `0010_self_healing_credit_aggregates`, and from 0.1.19 through 0.1.21 the 0.1.22 migration `0009_vertex_ai` too, both described below, and the notes for earlier releases still apply.

- **Stopped answers of Bedrock models cost the whole answer.** Until now, a streamed answer cost nothing when its client left before the end: someone pressed Stop, a timeout struck or the connection broke. (Only the native `invoke-stream` endpoint charged the input.) Now the gateway reads such an answer to its end and charges all of it, including the part that the client never received, because Bedrock reports what an answer used only then. So these requests appear in the usage history for the first time. Non-streaming answers were always charged in full. To limit what an answer can cost, set an output limit such as `max_completion_tokens`. See [Stopped answers](https://github.com/ricsam/ai-gateway/blob/main/docs/credits.mdx#stopped-answers).
- **Stopped answers of Vertex AI models stay free.** When the client leaves before the answer is complete, the gateway cancels the request and charges nothing.
- **Check your clients' timeouts.** With a Bedrock model, a request that times out at the client now costs its answer, and the retry costs another one. Log lines with `Client left` and `client=left` show which requests lost their client, and after how long. See [When the client leaves](https://github.com/ricsam/ai-gateway/blob/main/docs/chat-completions.mdx#when-the-client-leaves).
- **The gateway finishes its answers before it stops.** Earlier releases ended every running answer at once when a pod was replaced. Now a pod that gets `SIGTERM` takes no new requests, finishes and charges the answers that are running, and then ends. The chart's new value `terminationGracePeriodSeconds` allows it an hour. Most answers take minutes, but an old pod can stay in `Terminating` for that long, and a drain of its node waits for it. The pods that this upgrade replaces still run the earlier release, so they end their answers at once. See [Rolling updates and running answers](https://github.com/ricsam/ai-gateway/blob/main/docs/deployment/helm.mdx#rolling-updates-and-running-answers), and [Shutdown](https://github.com/ricsam/ai-gateway/blob/main/docs/operations/production.mdx#shutdown) for Docker, which allows 10 seconds by default.
- **The playground's Stop says what it costs.** It cancels an answer from Vertex AI. An answer from Bedrock is finished without showing the rest of it, and its cost appears when it's done.
- **Native streams that end in an error.** An error after the last event of a `converse-stream` or `invoke-stream` response no longer breaks the response off: the answer is delivered and charged.
- **Log lines.** `Client left, reading the answer to its end:`, `Client left, answer canceled and not charged:` and `Client left before the request was sent:` replace `Stream canceled:` and `Request canceled:`. The `Complete:` line of an answer whose client left ends with `client=left`; `stop=canceled` is gone. `Stream failed:` now covers the native endpoints too.

## Upgrading to 0.1.27

This release adds no database migration and no settings; upgrading from 0.1.25 or 0.1.26 needs no special steps. From 0.1.22 through 0.1.24, the pre-upgrade migration Job also applies the 0.1.25 migration `0010_self_healing_credit_aggregates`, and from 0.1.19 through 0.1.21 the 0.1.22 migration `0009_vertex_ai` too, both described below, and the notes for earlier releases still apply.

- **Every request is charged, whatever `X-Request-ID` it has.** The ID is for tracing only. It is still the completion's `id`, or the `X-Request-ID` header of a native endpoint's response, and it is still in the gateway's log lines and the ledger. A retry is another request and is charged as one, also with the same ID: the earlier promise to charge a repeated ID once is gone. If your clients retry by themselves, check how often, and send a new ID with every request if you store accounting by the completion's `id`. See [Request IDs](https://github.com/ricsam/ai-gateway/blob/main/docs/credits.mdx#request-ids).
- **Refusals in OpenAI's format.** When a model provider's safety check or your own Bedrock guardrail stops a Chat Completion, the response now has OpenAI's `refusal` text and the gateway's `stop_details` (category and explanation) next to `finish_reason: "content_filter"`, for Claude and Gemini alike. Gemini's blocked answers, which finished with `stop` when Google added a reason, are reported the same way. A non-streaming refusal no longer carries tool calls, and clients should never run a tool call from a refused stream. The playground shows the refusal too. See [Refusals](https://github.com/ricsam/ai-gateway/blob/main/docs/chat-completions.mdx#refusals).
- **Refusals that cost nothing.** Claude's refusals before any output that Anthropic doesn't bill (categories `cyber`, `cryptanalysis`, `general_harms` and `null`) now cost nothing. Their tokens stay in the usage history, with a description that says why. On the native Converse endpoints, this needs a request that asks for `stop_details`. See [Refusals that cost nothing](https://github.com/ricsam/ai-gateway/blob/main/docs/credits.mdx#refusals-that-cost-nothing).
- **Refusals in the log.** The `Stop reason:` line names a refusal's category and covers Gemini's refusals too. `category=missing` means that Claude refused and Bedrock didn't return the category the gateway asked for; such a refusal is charged. If every streamed refusal logs it, please open an issue.
- **Native `invoke-stream` charges fewer output tokens.** The tokens of a stream's first event were counted twice.
- **Descriptions in the ledger.** **Admin → Ledger**, `GET /management/v1/usage/events` and `aigctl usage events -o wide` now show each event's description.
- **If you query the database:** for calls from this release on, `usage_request_receipts.request_id` holds an ID of the gateway's own instead of the request ID. Join receipts to `credit_events` by `event_id` and `event_time`.

## Upgrading to 0.1.26

This release adds no database migration and no settings; upgrading from 0.1.25 needs no special steps. From 0.1.22 through 0.1.24, the pre-upgrade migration Job also applies the 0.1.25 migration `0010_self_healing_credit_aggregates`, and from 0.1.19 through 0.1.21 the 0.1.22 migration `0009_vertex_ai` too, both described below, and the notes for earlier releases still apply.

- **The gateway keeps running when PostgreSQL drops its connections.** In earlier releases, a dropped database connection ended the gateway's process, and Kubernetes restarted its container. PostgreSQL drops connections whenever it restarts, for example when the bundled database's pod is replaced, when it recovers from a backend that crashed, such as one killed for running out of memory, and when a connection is terminated (`pg_terminate_backend`, `idle_session_timeout`, a proxy). Now the pods keep running: `/healthz` still answers, `/readyz` answers `503` until the database accepts queries again, so the pods leave the Service meanwhile, and later queries open new connections. Requests that need the database fail until it is back. See [Health endpoints](https://github.com/ricsam/ai-gateway/blob/main/docs/operations/production.mdx#health-endpoints).
- **New log line.** Each dropped connection logs `[db] Database connection lost:` with the reason, such as `terminating connection due to administrator command (57P01)`.
- **Earlier crash logs may hold the database password.** The crash output of earlier releases printed the database client, including the password from `DATABASE_URL`. If the gateway's pods restarted when PostgreSQL did, their earlier logs (`kubectl logs --previous`, and any log store they were shipped to) may contain it: delete those logs or rotate the password.

## Upgrading to 0.1.25

This release adds migration `0010_self_healing_credit_aggregates`, which the pre-upgrade migration Job applies before the new application starts. It replaces the refresh policies of the three analytics aggregates, `credit_events_5m`, `credit_events_1h` and `credit_events_1d`, with policies without a start offset that keep the end offsets and schedules. It needs no backfill and changes no tables, ledger rows or balances. If a policy job starts at that moment, the two deadlock in TimescaleDB, and the migration tries again. Upgrading from 0.1.22 through 0.1.24 needs no other steps. From 0.1.19 through 0.1.21, the pre-upgrade migration Job also applies the 0.1.22 migration `0009_vertex_ai`, described below, and the notes for earlier releases still apply. The migration changes only the refresh policies, so an earlier application image still runs against the upgraded database, and the new policies stay.

- **Analytics catch up after TimescaleDB's job scheduler was down.** The analytics charts and summaries read the three aggregates, which TimescaleDB's job scheduler refreshes in the background. The policies of earlier releases refreshed only the last 30 minutes, 3 hours and 3 days, so when the scheduler had been down for longer, the rest of the outage was never refreshed: charts showed no usage for that time, and balance burn-downs, which add up the whole ledger before their range, were off in every range. Balances, the ledger, `/v1/credits` and usage history were right. Each run now refreshes every period that is still out of date, however old, and doesn't recompute the periods that are up to date.
- **The upgrade fills in earlier outages.** The new policies first run right after the migration and fill in what earlier outages left out, with no manual step. Where a lot is missing, those first runs take longer; later runs cost what they did.
- **Check the scheduler.** Nothing is refreshed while the scheduler is down, and TimescaleDB 2.19, the chart's bundled database, doesn't restart a scheduler that stopped with an error until the database restarts. See [Analytics aggregates](https://github.com/ricsam/ai-gateway/blob/main/docs/operations/production.mdx#analytics-aggregates) for how to check the scheduler and one account's aggregates, start the scheduler without a restart, and refresh the aggregates by hand.

## Upgrading to 0.1.24

This release adds no database migration; upgrading from 0.1.22 or 0.1.23 needs no special steps. From 0.1.19 through 0.1.21, the pre-upgrade migration Job also applies the 0.1.22 migration `0009_vertex_ai`, described below, and the notes for earlier releases still apply.

- **Gemini thought summaries.** Gemini models on Vertex AI with **Reasoning / effort** on now return summaries of their thinking in `reasoning_content` (`choices[0].delta.reasoning_content` when streaming, `choices[0].message.reasoning_content` otherwise), the field where clients such as opencode, Octomerge and the playground show Claude's reasoning. `content` holds only the answer (`null` for a tool-call turn without text). To get the summaries, the gateway sends the thinking level, at every effort, in Gemini's `thinking_config` with `include_thoughts` instead of in `reasoning_effort`, with which Vertex AI returns no thoughts. Other Vertex AI models still get `reasoning_effort`, and a client's own `extra_body` is still not forwarded. Gemini sometimes leaves short thinking without a summary. See [Gemini thought summaries](https://github.com/ricsam/ai-gateway/blob/main/docs/administration/vertex-ai.mdx#gemini-thought-summaries).
- Billing is unchanged: Vertex AI bills the thinking tokens either way and doesn't bill the summaries. Nothing needs changing on upgrade, and conversations started before it continue: thought signatures are still stored and found by tool call and by answer text, and the answers of earlier releases hold no summaries.

## Upgrading to 0.1.23

This release adds no database migration; upgrading from 0.1.22 needs no special steps. From 0.1.19 through 0.1.21, the pre-upgrade migration Job also applies the 0.1.22 migration `0009_vertex_ai`, described below, and the notes for earlier releases still apply.

- **Gemini efforts without `none`.** Gemini models on Vertex AI always think, so `GET /v1/models` no longer lists `none` among their `efforts`: Gemini 4 Neon lists `low`, `medium`, `high` and `xhigh`, other Gemini models `low`, `medium` and `high`. Their aliases and app tiers follow. A request that still sends `reasoning_effort: "none"` is accepted and runs at the model's own default, as before. A Gemini model whose default effort is `none` lists `default_effort: null`. Other models, Claude included, are unchanged. Clients that import the efforts, such as Octomerge's model connections, drop `none` for Gemini models when they next read `/v1/models`.

## Upgrading to 0.1.22

This release adds migration `0009_vertex_ai`, which the pre-upgrade migration Job applies before the new application starts. It creates the `vertex_configuration` table with one empty row (no project, location or API key) and the empty `thought_signatures` table: it is fast, needs no backfill and changes no existing data, and existing models stay on Bedrock. Upgrading from 0.1.19 through 0.1.21 needs no other steps. From 0.1.10 through 0.1.18, the pre-upgrade migration Job also applies the 0.1.19 migration (and from 0.1.10 or 0.1.11 the 0.1.12 migration, from 0.1.13 or earlier the 0.1.14 migration), and from 0.1.18 or earlier, register the new OpenID Connect callback before upgrading, as described under 0.1.19. Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below. The migration only adds tables, so an earlier application image still runs against the upgraded database; it neither lists nor serves Vertex AI models.

- **Google Vertex AI as a second provider.** Models with provider `vertex`, such as Gemini 4 Neon, are served by `/v1/chat/completions` through Vertex AI's OpenAI-compatible Chat Completions endpoint, with an API key bound to a service account. Nothing changes until you configure it: set the project, the default location (`global`, `eu`, `us` or a region such as `europe-west4`) and the API key in **Admin → Brand & providers → Google Vertex AI**, with `aigctl vertex set` and `aigctl vertex test`, or at `/management/v1/vertex`, then add models with provider **Google Vertex AI** in **Admin → Models** or with `aigctl models create --provider vertex`. A model's region field overrides the location. The API key is encrypted with `SETTINGS_ENCRYPTION_KEY`, like the AWS credentials. Until a project and key are configured, Vertex AI models return `503 provider_not_configured`. See [Google Vertex AI](https://github.com/ricsam/ai-gateway/blob/main/docs/administration/vertex-ai.mdx), which also covers the IAM role and the organization policy the key needs.
- **Egress.** The pods call the location's endpoint over HTTPS: `aiplatform.googleapis.com` for `global`, `aiplatform.eu.rep.googleapis.com` or `aiplatform.us.rep.googleapis.com` for the multi-regions, and `<region>-aiplatform.googleapis.com` for a region. The chart adds no NetworkPolicy; allow these hosts where you restrict egress yourself. Image URLs in requests for Vertex AI models are downloaded by the gateway under its existing image URL policy and sent to Vertex AI as data URLs.
- **Management keys.** `/management/v1/vertex` needs the new scopes `vertex.read` and `vertex.write`. Administrator sessions and `aigctl` in the pod hold every scope, but existing management keys don't gain new ones: create a key with `--scope 'vertex.*'` to manage Vertex AI with `aigctl --server` or automation.
- **Gemini.** **Automatic** reasoning control recognizes `gemini-*` model IDs and sends `reasoning_effort` as Gemini's thinking level (`low`, `medium` and `high`, and `xhigh` for Gemini 4 Neon). Gemini rejects tool calls sent back without their thought signatures, which OpenAI-format clients drop, so the gateway stores them in `thought_signatures`, per user and upstream model, for 7 days after their last use, and puts them back; they are deleted with their user, and expired ones hourly. Output is billed as completion plus reasoning tokens, and cached tokens at the cache read price (as input when the model has none). `web_search_options` and `extra_body` are not forwarded.
- The native `/api/gateway/bedrock/*` endpoints answer `400 model_not_available` for Vertex AI models. Bedrock models work as in 0.1.21, and the **Brand & AWS** admin page is now **Brand & providers**.

## Upgrading to 0.1.21

This release adds no database migration; upgrading from 0.1.19 or 0.1.20 needs no special steps. From 0.1.10 through 0.1.18, the pre-upgrade migration Job still applies the 0.1.19 migration (and from 0.1.10 or 0.1.11 the 0.1.12 migration, from 0.1.13 or earlier the 0.1.14 migration), and from 0.1.18 or earlier, register the new OpenID Connect callback before upgrading, as described under 0.1.19. Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below.

- `GET /v1/models` now also lists each model's `pricing` object in USD per million tokens (`input_per_million`, `output_per_million`, `cache_read_per_million`, `cache_write_per_million` for 5-minute writes, and `cache_write_1h_per_million` for 1-hour writes; optional cache rates are `null` when unset). An alias and its app tiers list their upstream model's. The existing fields are unchanged. See [Listing models](https://github.com/ricsam/ai-gateway/blob/main/docs/chat-completions.mdx#listing-models).
- Nothing needs changing on upgrade. Clients that read `pricing` estimate costs from the gateway's configured rates, so check the values in **Admin → Models** or with `aigctl models list -o wide`, and update them with `aigctl models update <model> --input-price <usd> --output-price <usd> --cache-read-price <usd> --cache-write-5m-price <usd> --cache-write-1h-price <usd>`.

## Upgrading to 0.1.20

This release adds no database migration; upgrading from 0.1.19 needs no special steps. From 0.1.10 through 0.1.18, the pre-upgrade migration Job still applies the 0.1.19 migration (and from 0.1.10 or 0.1.11 the 0.1.12 migration, from 0.1.13 or earlier the 0.1.14 migration), and from 0.1.18 or earlier, register the new OpenID Connect callback before upgrading, as described under 0.1.19. Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below.

- New values `config.clientIpHeaders` and `config.trustedProxies` (`CLIENT_IP_HEADERS` and `TRUSTED_PROXIES` outside Helm) tell the gateway where a request's client address is behind proxies, so that sign-in rate limits count each client separately and sessions record the client's address. Name a header that a proxy sets to the client's address alone, such as `cf-connecting-ip` behind Cloudflare, or list the addresses or CIDR ranges of the proxies that append to `X-Forwarded-For`. Unset, the gateway behaves as in 0.1.19. It refuses to start when an entry isn't a header name, an IP address or a CIDR range. See [Client IP addresses](https://github.com/ricsam/ai-gateway/blob/main/docs/deployment/helm.mdx#client-ip-addresses).
- The pods now restart when the chart's ConfigMap changes, for example `config.baseUrl` or the new values. Before, a changed value took effect only at the pods' next restart.

## Upgrading to 0.1.19

This release adds migration `0008_credit_rollover`, which the pre-upgrade migration Job applies before the new application starts. It adds `monthly_credit_mode` (default `reset`), `rollover_cap`, `monthly_spend_limit` and `monthly_credits_applied_at` to `user`, with check constraints. Existing accounts keep the monthly reset with no rollover cap and no monthly spend limit; the migration is fast, needs no backfill and changes no existing data. Upgrading from 0.1.10 through 0.1.18 needs no other database steps (from 0.1.10 or 0.1.11, the pre-upgrade migration Job also applies the 0.1.12 migration, and from 0.1.13 or earlier the 0.1.14 migration, described below). Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below. The migration only adds columns, so an earlier application image still runs against the upgraded database.

- **Register the new OpenID Connect callback before upgrading.** Better Auth moves from 1.5.3 to 1.7.27 for its security advisories, and the provider callback moves from `<BASE_URL>/api/auth/oauth2/callback/<provider-key>` to `<BASE_URL>/api/auth/callback/<provider-key>`. Add the new redirect URI at each identity provider before deploying and remove the old one afterwards. Every ID token is now verified, so a provider whose discovery publishes no `jwks_uri` is left unavailable, and a configured subject claim that is missing rejects the sign-in instead of falling back to `sub`. See [Redirect URI](https://github.com/ricsam/ai-gateway/blob/main/docs/administration/authentication.mdx#redirect-uri).
- Better Auth 1.7 tells clients apart for its rate limits, such as 3 sign-in attempts per 10 seconds, only by an `X-Forwarded-For` header that holds a single address. Requests without one, or with a list of addresses, share one limit per path, and the log says `Rate limiting could not determine a client IP` once. 1.5.3 didn't limit requests without the header and used the first address of a list.
- The image runs Bun 1.4.5, a security release that updates BoringSSL, c-ares, llhttp and HTTP/3; 1.4.4 fixed the brotli decoder's CVE-2026-111497. The base image is pinned by digest.
- **Monthly credit control.** Each account has a monthly credit mode: `reset` (the default, as before) or `rollover`, which adds the monthly credits to the balance, up to an optional rollover cap. An optional maximum monthly spend, in either mode, caps the metered usage charged in a UTC calendar month; past it, inference returns `402 monthly_spend_limit_reached` until the next month. Set them in **Admin → Users** and **Admin → Groups**, with `--monthly-credit-mode`, `--rollover-cap` and `--monthly-spend-limit` on `aigctl users create`/`update` and `aigctl groups bulk-update`, or with the management API's `monthlyCreditMode`, `rolloverCap` and `monthlySpendLimit`. A rollover account receives one month's credits once per UTC month, so applying monthly credits by hand again skips it, while reset accounts are reset every time, as before. `/v1/credits` and the `/v1/usage` `credits` object add `monthly_credit_mode`, `rollover_cap`, `monthly_spend_limit` and `monthly_spend_remaining`. See [Monthly credits](https://github.com/ricsam/ai-gateway/blob/main/docs/credits.mdx#monthly-credits).
- **Analytics.** Every analytics page offers **Custom range** (From and To, to the minute), and **Admin → Analytics** has a **People** filter for any users and groups. The management API's analytics endpoints take `start` and `end` (ISO 8601 dates, or dates and times with `Z` or a UTC offset) as an alternative to `timeRange`, and repeated `userId` and `groupId`, up to 100 in all; sending both now selects their union instead of returning `400`. `aigctl analytics` takes `--from`/`--to` and repeated `--user`/`--group`. Throughput's `activeHours` can now be fractional, and the charts use the Okabe-Ito palette instead of shades of blue. See [Analytics time ranges](https://github.com/ricsam/ai-gateway/blob/main/docs/administration/management-api.mdx#analytics-time-ranges).
- **Upstream failures.** A refused, reset or timed-out connection to Bedrock, a DNS or HTTP/2 failure, or a 502/503/504 from a proxy in front of it now returns `503 service_unavailable` instead of `500` with the SDK's message, on Chat Completions and the native Bedrock endpoints, so clients retry it. A streamed Chat Completion whose upstream breaks off before the end now ends with an error event (`code: stream_interrupted`) instead of `data: [DONE]`, after charging the usage that arrived. Other gateway-side failures return `500 internal_error` with `Internal server error` and log the details. New log lines: `Upstream unavailable:`, `Stream failed:` and `Stream completed with no usage metadata:`. See [When the upstream breaks off a stream](https://github.com/ricsam/ai-gateway/blob/main/docs/chat-completions.mdx#when-the-upstream-breaks-off-a-stream).
- **Web UI.** Pages no longer answer `500` when the request's `Host` header doesn't lead back to the server, for example behind `kubectl port-forward` on a local port other than 3000. The server reads its HTML from its own listener instead of the `Host` header's address, so it no longer sends a client's cookies or `Authorization` header there, and page routes answer methods other than `GET` and `HEAD` with `405`.

## Upgrading to 0.1.18

This release adds no database migration; upgrading from 0.1.10 through 0.1.17 needs no special steps (from 0.1.10 or 0.1.11, the pre-upgrade migration Job still applies the 0.1.12 migration, and from 0.1.13 or earlier the 0.1.14 migration, described below). Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below.

- `GET /v1/models` now also lists each model's `context_window` (`null` when none is configured) and `max_output_tokens`, the most output tokens a request may ask for. An alias and its app tiers list their upstream model's. The existing fields are unchanged. See [Listing models](https://github.com/ricsam/ai-gateway/blob/main/docs/chat-completions.mdx#listing-models).
- Nothing needs changing on upgrade. Clients that read these fields size their requests by them, so check the values in **Admin → Models** or with `aigctl models list -o wide`, and set them with `aigctl models update <model> --context-window <tokens> --max-output-tokens <tokens>`.

## Upgrading to 0.1.17

This release adds no database migration; upgrading from 0.1.10 through 0.1.16 needs no special steps (from 0.1.10 or 0.1.11, the pre-upgrade migration Job still applies the 0.1.12 migration, and from 0.1.13 or earlier the 0.1.14 migration, described below). Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below.

- `GET /v1/models` now also lists each model's, alias's and app tier's display `name`, the `efforts` a request may send as `reasoning_effort`, its `default_effort` (`null` when none is configured), and, for pinned aliases and their app tiers, the `effort` they always run at. The existing fields are unchanged. See [Listing models](https://github.com/ricsam/ai-gateway/blob/main/docs/chat-completions.mdx#listing-models).
- Nothing needs changing on upgrade. To show readable names in clients, name your aliases (`aigctl aliases update <alias> --name 'Claude Opus 5.5'`): an alias created with aigctl without `--name` is named after its ID.

## Upgrading to 0.1.16

This release adds no database migration; upgrading from 0.1.10 through 0.1.15 needs no special steps (from 0.1.10 or 0.1.11, the pre-upgrade migration Job still applies the 0.1.12 migration, and from 0.1.13 or earlier the 0.1.14 migration, described below). Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below.

- Models, model aliases and apps can be managed through the management API (`/management/v1/models`, `/model-aliases` and `/model-apps`; scopes `models.read` and `models.write`) and with `aigctl models`, `aigctl aliases` and `aigctl apps`, not only in the admin UI. See [Models, aliases and apps](https://github.com/ricsam/ai-gateway/blob/main/docs/administration/management-api.mdx#models-aliases-and-apps).
- `GET /management/v1/models` entries now include `available`: whether `/v1/models` lists the model. The other fields are unchanged.
- In **Admin → Models**, emptying a cache price, the context window, the description or the region and saving now clears it; before, the earlier value was kept. Model saves now refuse prices above 999,999,999,999 and non-integer token limits with a validation error instead of failing with a server error.
- Model, alias and app audit events now record the entry's public ID or app name, and alias and app updates record the changed fields.
- The image no longer includes `.env` files from the build directory. Published images were built without them; this protects local `docker build` and `docker compose build` runs.

## Upgrading to 0.1.15

This release adds no database migration; upgrading from 0.1.10 through 0.1.14 needs no special steps (from 0.1.10 or 0.1.11, the pre-upgrade migration Job still applies the 0.1.12 migration, and from 0.1.13 or earlier the 0.1.14 migration, described below). Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below.

- The image includes `aigctl`, a management CLI for users, groups, inference and management keys, credits, settings, branding, AWS credentials, login providers, audit history, usage and analytics: `kubectl exec -it deploy/<release>-ai-gateway -- aigctl users list`. Inside the container it works on the gateway's database directly, so it needs no management key; its changes are audited as `cli aigctl@<pod>`. Treat `pods/exec` on the namespace as administrative access to the gateway. With `--server` and a management key, it also works against the management API from elsewhere.
- `aigctl setup init` completes first-boot setup from inside the cluster, so a new installation never has to expose an open `/setup` page. `helm install` now prints the command.
- `GET /management/v1/users?search=` matches the username and display name as well as the email, and treats `%` and `_` literally.
- The management API answers `409 conflict` instead of `500` when a name is already taken (for example a duplicate group name), and its error log no longer includes query parameters.

## Upgrading to 0.1.14

This release adds migration `0007_reasoning_replay`, which the pre-upgrade migration Job applies before the new application starts. It creates the empty `reasoning_replay_entries` table and adds `application_settings.reasoning_replay_enabled` (default `true`): it is fast, needs no backfill and changes no existing data. Upgrading from 0.1.10 through 0.1.13 needs no special steps (from 0.1.10 or 0.1.11, the pre-upgrade migration Job also applies the 0.1.12 migration described below). Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below. The migration only adds a table and a column, so an earlier application image still runs against the upgraded database.

- Chat Completions now send Claude's earlier reasoning back to Bedrock. OpenAI-format clients never receive thinking signatures, so the gateway stores the reasoning blocks of each Claude response with thinking on and puts them back, unmodified and in place, into the matching assistant turns of later requests, as long as the conversation before them is unchanged. In tool loops Claude continues from its earlier reasoning instead of working the problem out again at every step. Replayed reasoning counts as input tokens, mostly cache reads. See [Reasoning across turns](https://github.com/ricsam/ai-gateway/blob/main/docs/chat-completions.mdx#reasoning-across-turns).
- Stored reasoning belongs to one user and upstream model, is kept for 7 days after its last use and is deleted with its user. A long max-effort step can store up to about a megabyte, so the table grows with thinking-heavy usage. **Admin → Brand & providers → Inference → Send Claude's earlier reasoning back** (or `reasoningReplayEnabled` at `/management/v1/settings`) turns replay off and deletes what is stored.
- Replay never fails a request: on Claude Opus, Sonnet and Haiku 5.5 and later the gateway sends `thinking.block_binding.prefix_mismatch_behavior: "drop_block"` with the `thinking-binding-controls-2026-08-01` beta, and a request Bedrock rejects is sent once more without replayed reasoning.
- New log lines: `[OpenAI Proxy] Reasoning replay: request=…` for each request with thinking (replayed, missing and stale turns), `Reasoning stored:`, `Reasoning replay rejected, retrying without it` and `Bedrock dropped replayed reasoning`.

## Upgrading to 0.1.13

This release adds no database migration; upgrading from 0.1.10, 0.1.11 or 0.1.12 needs no special steps (from 0.1.10 or 0.1.11, the pre-upgrade migration Job still applies the 0.1.12 migration described below). Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below.

- Streamed Chat Completions now log why Bedrock ended each response, as non-streamed ones already did. A warning `[OpenAI Proxy] Stop reason: request=… model=… stream=… stop=…` is logged when a response ends for a reason other than finishing its turn, calling a tool or reaching a stop sequence, such as a content filter, guardrail, output limit or malformed output, and every `Complete:` line includes `stop=<reason>`.
- `Complete:` and `Stream canceled:` lines also include `request=<id>`, the request ID of the request's first log line (the client's `X-Request-ID` when it supplies a valid one), so a stopped or cancelled response can be traced to its client request. The non-streaming warning no longer fires for `tool_use` or `stop_sequence`, and its old `Non-streaming stop reason:` wording is replaced by the line above; update log searches or alerts that match the old text.

## Upgrading to 0.1.12

This release adds migration `0006_realtime_credit_aggregates`, which the pre-upgrade migration Job applies before the new application starts. It only switches the `credit_events_5m`, `credit_events_1h`, and `credit_events_1d` continuous aggregates to real-time aggregation (`timescaledb.materialized_only = false`): it is fast, keeps all data, needs no backfill, and leaves the refresh policies unchanged. Upgrading from 0.1.10 or 0.1.11 needs no special steps. Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below.

- Analytics charts include usage up to the time of the request, including the current day and hour, and count the in-window part of the window's first bucket. Earlier releases left out usage that the refresh policies had not yet materialized, such as the whole current day in day-bucketed charts, and usually showed the first bucket, such as the first day of **Last 7 days**, as empty. Charts with intervals of 5 minutes or longer now also aggregate ledger rows newer than each aggregate's last refresh, so they can take slightly longer.
- A new **Throughput** card on **Admin → Analytics**, the admin user and group pages, and **Profile** shows steady-state and peak tokens and requests per minute and the average input and output tokens per request, overall and per upstream model: the values a Bedrock quota increase request asks for. The management API serves them at `GET /management/v1/analytics/throughput` with the `usage.read` scope. They are computed from the raw ledger without a new migration; on large ledgers, system-wide values over long ranges can take several seconds.

## Upgrading to 0.1.11

This release adds no database migration; upgrading from 0.1.10 needs no special steps. Upgrading from 0.1.9 or earlier still applies the 0.1.10 migration, so follow the 0.1.10 procedure below.

- `/v1/usage` adds a versioned, top-up-inclusive `budget` object and `observed_at`; the existing `credits` fields are unchanged.
- Analytics `timeRange` values, in the dashboards and the management API, are rolling windows ending now. The values are unchanged, but `month`, `quarter`, and `year` now mean exactly 30, 90, and 365 days instead of calendar months or years.
- Admin ledger usage summaries count only inference events. Administrator balance changes and monthly resets still change balances and stay in the ledger, but no longer count as consumption or requests.

## Upgrading to 0.1.10

Account enablement now controls both login and API access; the separate per-user API switch is removed. Existing valid keys work for enabled accounts even if their legacy API flag was disabled. Disabled accounts remain blocked, and key scopes, expiry, revocation, and credit limits still apply.

The pre-upgrade migration drops the obsolete `user.api_enabled` column. Back up the database and stop old application replicas before upgrading: old binaries require that column, so a rolling upgrade would leave them querying a removed column. Preserve your existing Helm values, secrets, and database/PVCs, and let the new chart restore the configured replica count. Do not reuse an old `image.tag` override. A Helm rollback does not undo database migrations; restoring an older application requires restoring a compatible database schema first.

## Release

Publish the application commit's image first and verify its AMD64 and ARM64 manifests. Bump `version` in `Chart.yaml`, set `appVersion` and the default `image.tag` to that published `sha-<full-commit-sha>`, and push to `main`. `.github/workflows/release-helm-chart.yml` packages the chart, creates a GitHub release, updates the `gh-pages` repository snapshot, and deploys it to GitHub Pages. `.github/workflows/publish-container-image.yml` builds the runtime image for AMD64 and ARM64 and publishes it to GHCR.
