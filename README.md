# AI Gateway

A self-hosted AI gateway for AWS Bedrock and Google Vertex AI with an OpenAI-compatible inference API and database-backed administrative control plane. Administrators manage local users, groups, models/pricing, branding, login integrations, AWS and Vertex AI credentials, credits, management keys, and audit history at runtime.

## First boot

The application needs only four deployment values:

```dotenv
BASE_URL=https://gateway.example.com
DATABASE_URL=postgres://...
BETTER_AUTH_SECRET=<strong random secret>
SETTINGS_ENCRYPTION_KEY=v1:<base64 of exactly 32 random bytes>
```

Run migrations, start the service, and visit `/setup`, or complete setup from inside the cluster with `aigctl setup init` (see [Management CLI](#management-cli)). The first successful setup creates the initial local administrator and permanently closes setup. **Do not expose an unconfigured installation's Ingress until an operator can immediately complete setup.** A safe rollout creates the database and private service first, completes setup through `aigctl setup init` or a protected tunnel/port-forward, then enables public Ingress.

The encryption key protects OIDC, trusted-header, and AWS secret material. Back it up with the database; losing it makes encrypted settings unrecoverable. Do not rotate it by replacing the environment value alone—decrypt/re-encrypt all envelopes in a maintenance operation first.

## Management API

The stable management base is `/management/v1`; its OpenAPI document is `/management/v1/openapi.json`. Browser calls use an enabled administrator session and same-origin mutation checks. Automation uses one-time-displayed `aigm_` management keys with granular scopes. Management keys cannot invoke `/v1` inference.

```sh
curl https://gateway.example.com/management/v1/users \
  -H 'Authorization: Bearer aigm_...'
```

Core resources include users and passwords, groups/memberships and bulk user controls, models, model aliases and apps, auth providers, branding/assets, inference settings, AWS and Vertex AI settings/tests, usage reporting, management keys, and audit events. Configuration updates use revisions. Secret writes use `{ "operation": "preserve" }`, `{ "operation": "replace", "value": "..." }`, or `{ "operation": "clear" }`; plaintext secrets are never returned.

The analytics dashboards and `GET /management/v1/analytics/throughput` report the values a Bedrock quota increase request asks for: steady-state and peak tokens and requests per minute, and average input and output tokens per request, overall and per upstream model. Tokens follow Bedrock's quota accounting (input, cache writes and output; no cache reads or output burndown). See [Throughput and Bedrock quotas](docs/administration/models-and-aws.mdx#throughput-and-bedrock-quotas).

Analytics cover a rolling window (`timeRange`) or a custom one (`start` to `end`), for all users or for selected users and groups together (repeatable `userId` and `groupId`). The dashboards offer the same as **Custom range** and, on **Admin → Analytics**, the **People** filter. See [Custom windows](docs/administration/management-api.mdx#custom-windows) and [Analytics for users and groups](docs/administration/management-api.mdx#analytics-for-users-and-groups).

The charts read TimescaleDB continuous aggregates of the credit ledger. Migration `0010_self_healing_credit_aggregates` removes the start offset of their refresh policies, so that each run refreshes every period that is still out of date: after TimescaleDB's job scheduler was down, the first runs fill in the outage. Before, the policies refreshed only the last 30 minutes, 3 hours and 3 days, and the rest of a longer outage stayed empty: charts showed no usage for it, and balance burn-downs were off in every range. See [Analytics aggregates](docs/operations/production.mdx#analytics-aggregates).

## Management CLI

The container image includes `aigctl`, a command-line client for every management API operation. Inside the gateway container it works on the gateway's database directly, so cluster operators manage the gateway with `kubectl exec` and no management key; changes are audited as `cli aigctl@<pod>`:

```sh
kubectl -n ai-gateway exec -it deploy/ai-gateway-ai-gateway -- aigctl users list
kubectl -n ai-gateway exec -it deploy/ai-gateway-ai-gateway -- aigctl setup init --username admin --email admin@example.com
kubectl -n ai-gateway exec -it deploy/ai-gateway-ai-gateway -- aigctl users create --username alice --email alice@example.com --monthly-credits 50
kubectl -n ai-gateway exec deploy/ai-gateway-ai-gateway -- aigctl management-keys create --name ci --scope 'users.*' --expires 90d
```

Commands cover first-boot setup, users and passwords, inference and management keys, groups, credits, models, model aliases and apps, settings, branding, AWS and Vertex AI credentials, login providers, audit history, usage and analytics, plus `aigctl api` for raw requests. Passwords and secrets are read from a hidden prompt or standard input, never from arguments, which `kubectl exec` records in the Kubernetes audit log. Because pod access already exposes the database credentials, treat `pods/exec` on the gateway as full administrative access. With `--server https://gateway.example.com` and `AI_GATEWAY_MANAGEMENT_KEY`, the same commands use a gateway's management API from anywhere. See [Management CLI](docs/administration/cli.mdx).

## Inference API

| Method | Endpoint | Inference-key scope |
| --- | --- | --- |
| `POST` | `/v1/chat/completions` | `ai.invoke` |
| `GET` | `/v1/models` | `models.read` |
| `GET` | `/v1/credits` | `credits.read` |
| `GET` | `/v1/usage` | `credits.read` |
| `GET` | `/user/daily/activity` | `credits.read` |
| `POST` | `/api/gateway/bedrock/invoke` | `ai.invoke` |
| `POST` | `/api/gateway/bedrock/invoke-stream` | `ai.invoke` |
| `POST` | `/api/gateway/bedrock/converse` | `ai.invoke` |
| `POST` | `/api/gateway/bedrock/converse-stream` | `ai.invoke` |

`/v1/chat/completions` serves Bedrock models and Google Vertex AI models (such as Gemini 4 Neon on the EU endpoint), which use Vertex AI's OpenAI-compatible endpoint with an API key bound to a service account; the gateway keeps Gemini's tool-call thought signatures for clients that drop them. See [Google Vertex AI](docs/administration/vertex-ai.mdx). The four native compatibility endpoints serve Bedrock models only and retain Bedrock request/response shapes, managed prompt caching, raw NDJSON/binary streaming, and metered settlement. Send an `X-Request-ID` to trace a request in its response, the log and the ledger. It has no effect on charging: every request is charged for its own usage, a retry included. The OpenAI endpoint accepts the same header.

The OpenAI endpoint accepts images as base64 data URLs or public `http(s)` URLs (downloaded under an SSRF-restricted policy that administrators can turn off in Admin → Branding & providers → Inference), including images inside tool results. `reasoning_effort` (`none` through `max`) maps to Claude adaptive thinking with `output_config.effort`, Claude thinking budgets, Nova 2 `reasoningConfig`, gpt-oss `reasoning_effort`, or the Gemini thinking level on Vertex AI according to each model's reasoning control, and models can define a default effort. See [Chat Completions](docs/chat-completions.mdx).

When the upstream model provider cannot be reached (a refused, reset or timed-out connection), inference endpoints return `503` with code `service_unavailable` and a message that names no upstream address; the gateway log has the details under the request ID. An OpenAI-format stream that the upstream breaks off before the model finished ends with an `error` event instead of `data: [DONE]`, and usage the upstream reported before that is still charged. See [When the upstream breaks off a stream](docs/chat-completions.mdx#when-the-upstream-breaks-off-a-stream).

When a client leaves before its answer is complete, for example because someone pressed Stop, a request to Vertex AI is canceled and costs nothing. An answer from Bedrock is read to its end and charged in full, because Bedrock reports what an answer used only then. See [Stopped answers](docs/credits.mdx#stopped-answers). When the gateway itself is stopped, it first finishes and charges the answers that are running, so give its container the time for that; see [Shutdown](docs/operations/production.mdx#shutdown).

When a model provider's safety check refuses a response, or your own Bedrock guardrail stops it, the OpenAI endpoint finishes it with `content_filter`, a `refusal` text to show, and the provider's category and explanation in `stop_details` (a gateway extension), for Claude and Gemini alike. See [Refusals](docs/chat-completions.mdx#refusals). Claude's refusals before any output that Anthropic doesn't bill cost nothing; see [Refusals that cost nothing](docs/credits.mdx#refusals-that-cost-nothing).

`/v1/models` lists, besides OpenAI's fields, each ID's display `name`, its model's `context_window` (`null` when none is configured), `max_output_tokens`, and `pricing` (USD per million tokens for input, output, and optional cache reads and writes), the `efforts` a request may send as `reasoning_effort`, the `default_effort` a request without one runs at (`null` when none is configured), and, for a pinned alias and its app tiers, the `effort` they always run at. An alias and its app tiers list their upstream model's context window, output limit, and pricing. Clients can use them to offer each model under its name with its effort choices, size requests to the model, and estimate costs from the gateway's configured rates. See [Listing models](docs/chat-completions.mdx#listing-models).

OpenAI-format clients cannot send Claude's thinking signatures back, so the gateway stores the reasoning blocks of each Claude thinking response (per user and upstream model, for 7 days after last use) and puts them back, unmodified and in place, into the matching assistant turns of later requests. Claude then continues from its earlier reasoning in tool loops instead of repeating it. Reasoning is only replayed while the conversation before it is unchanged, never fails a request (Bedrock rejections are retried once without it), and can be turned off in Admin → Branding & providers → Inference, which also deletes what is stored. See [Reasoning across turns](docs/chat-completions.mdx#reasoning-across-turns). Migration `0007_reasoning_replay` adds the `reasoning_replay_entries` table and the setting.

Inference keys begin with `aig_`, are shown once, and are stored as SHA-256 digests. The app remains healthy and ready before AWS or Vertex AI is configured; inference for that provider's models then returns `provider_not_configured`. Configure encrypted static AWS credentials and a default region, and a Vertex AI project, default location and API key, in Admin → Branding & providers (or `aigctl aws` and `aigctl vertex`). Per-model region and location overrides remain supported.

## Model aliases and apps

1. Configure the real Bedrock or Vertex AI model, reasoning control, pricing and output limit in **Admin → Models**.
2. In **Admin → Model aliases**, create a public ID such as `claude-opus-max-thinking`, choose its upstream model, and choose **Reasoning configured by**: **Alias (pinned)** or **Client (OpenAI options)**.
3. In **Admin → Apps**, create `chat-app` and map its `max` tier to that alias. Apps start with min/low/medium/high/max tiers; add, remove or rename tiers as needed.
4. Clients send `"model": "chat-app-max"`. For client-configured aliases, they can also send the supported OpenAI Chat Completions option `reasoning_effort` (for example `none`, `low`, `medium`, or `high`). Remapping the tier changes its target without changing that public ID.

The same steps work from a terminal or automation: `aigctl models`, `aigctl aliases` and `aigctl apps` in the gateway container, or `/management/v1/models`, `/model-aliases` and `/model-apps` with the `models.read` and `models.write` scopes:

```sh
aigctl models create --model-id us.anthropic.claude-opus-4-6-v1 --name 'Claude Opus 4.6' --input-price 5 --output-price 25 --thinking on
aigctl aliases create claude-opus-max-thinking --upstream 'Claude Opus 4.6' --thinking on --effort max
aigctl apps create chat-app --map max=claude-opus-max-thinking
```

Enabled aliases and mapped app tiers appear in `/v1/models` (under their names: the alias's name, or `<app> / <tier>`), model pricing and the playground. Alias mode (the backward-compatible default, `reasoningSource: "alias"`) pins thinking and effort and overrides client reasoning controls. Client mode (`reasoningSource: "client"`) ignores the alias’s stored thinking/effort fields and honors client `reasoning_effort`; omission falls back to the upstream model’s configured default, then its provider default. App tier IDs inherit the mapped alias’s mode. Pricing, region, caching and limits come from the actual upstream. Responses retain the requested public model ID; billing and usage analytics record the upstream model. Disabled dependencies and unmapped tiers are not exposed. Referenced aliases/models cannot be deleted until remapped, and all public IDs must be unique (including disabled or unmapped tiers).

In pinned mode, effort and thinking are independent where supported. Unsupported combinations—including thinking off on always-thinking models—are rejected, and pinned efforts must be supported rather than silently clamped. Native Converse supports aliases; pinned native Invoke alias rewriting supports Anthropic models only (use Converse or Chat Completions for other model families). Client-mode aliases and their app tier IDs route native Bedrock requests without overriding native reasoning options. Existing direct-model requests and pinned aliases are unchanged. Apply database migrations before running this version; no aliases or apps are seeded automatically.

## Monthly credits

Each user has a monthly quota (`defaultMonthlyCredits`) and a monthly credit mode. On the first day of each UTC month, **reset** (the default) sets the balance to the quota, so unspent credits expire; **rollover** adds the quota to the balance, so unspent credits carry over, trimmed so the balance does not pass an optional rollover cap (and skipped at or above it). A rollover account receives one month's quota once per UTC month, also when an administrator applies monthly credits by hand. An optional maximum monthly spend caps the metered usage an account can be charged in a UTC month, whatever its balance, in either mode: inference then returns `402 monthly_spend_limit_reached` until the next month, and the request that reaches the limit is charged only up to it.

For example, a $100 quota with rollover, a $600 rollover cap and a $300 maximum monthly spend lets an account bank up to six months of credits but spend at most three months' worth in one month. Set them per user in Admin → Users (**Credit control**), for the members of groups in Admin → Groups, with `aigctl users update alice --monthly-credit-mode rollover --rollover-cap 600 --monthly-spend-limit 300` (or `aigctl groups bulk-update`), or with the management API's `monthlyCreditMode`, `rolloverCap` and `monthlySpendLimit`. `/v1/credits`, `/v1/usage` and the profile page report them, with what the spend limit leaves this month. Migration `0008_credit_rollover` adds the settings; existing accounts keep the monthly reset with no cap or limit. See [Monthly credits](docs/credits.mdx#monthly-credits).

## Authentication and groups

Local username/password login is always the recovery path. Public registration is disabled after the atomic first-boot transaction. Administrators create local users, choose initial passwords, and may force password change on first login. Account enablement controls both login and API access. API requests still require a valid inference key with the required scopes, and inference requires sufficient credits. Disabling a user invalidates sessions and blocks their inference keys. Final enabled-administrator safeguards cover demotion, disablement, and deletion.

The legacy per-user `apiEnabled` control has been removed. Enabled users previously blocked by that flag can now use their existing valid keys; disabled accounts stay disabled. Migration `0005_remove_user_api_enabled` drops only the obsolete column and preserves users, keys, and balances. Coordinate the migration with the application upgrade: older application versions still require that column.

Groups organize membership and reporting; credits remain user-owned. The Groups screen can select multiple groups and apply monthly quota, credit control or account-enablement changes to the union of their members. External identities are anchored by provider and immutable subject. Implicit email-based account linking is disabled by default; a controlled migration option can reconcile exact existing email matches when the provider is the sole enabled OIDC integration.

The Authentication screen and management API configure generic OIDC and trusted-header providers, encrypted secrets, discovery tests, claim/header mapping, provisioning policy, and no-restart revisions. Trusted-header authentication is an explicit advanced mode: the immediate TCP peer must match a configured CIDR, the proxy must strip client-supplied identity headers, and every request must carry the configured shared secret. Forwarded client-IP headers are never used as the trusted source address.

## Operations

### Local development / Compose

```sh
cp .env.example .env
# Generate strong BETTER_AUTH_SECRET and SETTINGS_ENCRYPTION_KEY values.
docker compose up --build -d
```

Compose runs the pinned `timescale/timescaledb:2.19.3-pg17` distribution, a one-shot migration, and the app. No OIDC, AWS, bootstrap-admin, or branding values belong in Compose. Set `POSTGRES_PORT` only when host access to PostgreSQL is needed; application traffic uses the internal service.

### Helm

The chart is published as a public HTTPS Helm repository and pins a public `ghcr.io/ricsam/ai-gateway:sha-<full-commit-sha>` multi-platform image for each release:

```sh
helm repo add ai-gateway https://ricsam.github.io/ai-gateway
helm repo update
helm upgrade --install ai-gateway ai-gateway/ai-gateway \
  --namespace ai-gateway --create-namespace \
  --set config.baseUrl=https://gateway.example.com \
  --set secrets.existingSecret=ai-gateway-secrets \
  --set ingress.enabled=true \
  --set ingress.host=gateway.example.com
```

The default image is pinned for reproducible deployments; set `image.tag=sha-<full-commit-sha>` only to select another build. The existing secret contains `DATABASE_URL`, `BETTER_AUTH_SECRET`, and `SETTINGS_ENCRYPTION_KEY`. The bundled database uses the pinned TimescaleDB/PostgreSQL 17 image and defaults to `ReadWriteOnce` with `rook-ceph-block`; use external TimescaleDB for HA. Plain PostgreSQL is not supported: the migration intentionally fails if the `timescaledb` extension cannot be created. External operators should provision a TimescaleDB release compatible with PostgreSQL 17 and permit the migration role to create the extension. ServiceAccount annotations remain generic infrastructure and do not imply workload-identity support. Behind proxies, set `config.clientIpHeaders` (such as `cf-connecting-ip`) or `config.trustedProxies` so that sign-in rate limits count each client separately (`CLIENT_IP_HEADERS` and `TRUSTED_PROXIES` outside Helm). See the [Helm deployment guide](docs/deployment/helm.mdx) for repository publication, client IP addresses and complete installation options.

### Backups and recovery

Back up TimescaleDB and `SETTINGS_ENCRYPTION_KEY` together. Restore them as a pair and retain `BETTER_AUTH_SECRET` if existing sessions should remain valid. Use Timescale-aware logical backups (`pg_dump`/`pg_restore` with the extension installed at the same compatible version) or a storage/database snapshot that includes extension catalogs. Restore into an empty database, install TimescaleDB first, restore, then run migrations and verify `timescaledb_information.hypertables`, all three `credit_events_*` continuous aggregates (real-time, with `materialized_only` false), their refresh jobs (without a start offset), and the compression policy. Test restores regularly; do not reset by dropping extension-owned views individually.

With cluster access, recover a local administrator from inside the gateway container (aigctl asks for the password):

```sh
kubectl -n ai-gateway exec -it deploy/ai-gateway-ai-gateway -- aigctl users set-password admin
kubectl -n ai-gateway exec deploy/ai-gateway-ai-gateway -- aigctl users update admin --role admin
kubectl -n ai-gateway exec deploy/ai-gateway-ai-gateway -- aigctl users enable admin
```

With only database access, recover it offline:

```sh
DATABASE_URL=postgres://... bun run admin:recover -- username 'new-strong-password'
```

Both promote/enable the user, replace or create its credential account, revoke sessions, and require another password change after login. Neither reopens first-boot setup.

Rotate AWS keys by saving replacement credentials in Admin → Branding & providers, testing a configured model, then revoking the former key in AWS. Clearing credentials makes enabled models unavailable. Secret values and sensitive test errors are excluded from API responses and audit metadata.

## Development checks

```sh
bun install --frozen-lockfile
bun run routes:generate
bun run typecheck
bun test
bun run db:migrate
TIMESCALE_ADMIN_URL=postgres://... bun run timescale:verify
TIMESCALE_ADMIN_URL=postgres://... bun run users:verify-access
TIMESCALE_ADMIN_URL=postgres://... bun run ledger:verify
TIMESCALE_ADMIN_URL=postgres://... bun run charging:verify
TIMESCALE_ADMIN_URL=postgres://... bun run throughput:verify
TIMESCALE_ADMIN_URL=postgres://... bun run reasoning:verify
TIMESCALE_ADMIN_URL=postgres://... bun run cli:verify
TIMESCALE_ADMIN_URL=postgres://... bun run credits:verify

docker compose config
helm lint charts/ai-gateway
helm template ai-gateway charts/ai-gateway --set secrets.values.authSecret=test --set secrets.values.settingsEncryptionKey=v1:test --set secrets.values.databaseUrl=postgres://example
```

This is a greenfield pre-release baseline. The product intentionally excludes RAG/documents/embeddings and persistent full-chat features. Current group analytics use current-membership attribution, so a user in multiple groups contributes to every applicable group summary.
