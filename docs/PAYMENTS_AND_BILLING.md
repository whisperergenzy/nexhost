# NEXHOST payments and billing

## Current implementation

The billing foundation is intentionally safe for local development. It adds persistent plan, order, transaction, and subscription records plus authenticated read/order APIs.

Supported payment-method identifiers:

- `mtn_momo` — MTN Mobile Money
- `orange_money` — Orange Money
- `bank` — bank/card payment integrations
- `crypto` — cryptocurrency payment integrations

All amounts are stored as integer minor units with an ISO 4217 currency code (the initial schema default is XAF). Prices and plan limits are stored in the database; no commercial prices have been invented or seeded.

## API

All endpoints require the normal NEXHOST bearer-token authentication.

- `GET /api/billing/plans` — active plans and supported payment methods.
- `POST /api/billing/orders` — records a pending order. Body: `{ "planId": "...", "paymentMethod": "mtn_momo", "idempotencyKey": "unique-client-key" }`.
- `GET /api/billing/orders` — current user's recent orders.
- `GET /api/billing/subscription` — current user's active/trialing/past-due subscription, if any.

Order creation is idempotent per account. Reusing a key for a different plan or payment method returns HTTP 409.

## Deliberately not enabled yet

No payment provider is connected in this phase. The order API does not collect money, create a provider checkout session, or activate a subscription. A browser redirect or client-side success message must never mark an order as paid.

Before live payments can be enabled, each provider needs its own server-side adapter, credential storage, signed webhook/callback verification, amount/currency/reference checks, replay protection, reconciliation, and tested failure/refund paths. Only a verified provider event may transition an order to paid and activate/extend a subscription.

Set `NEXHOST_PAYMENTS_ENABLED` only after those provider integrations and operational checks are complete. The current code intentionally reports checkout as unavailable even if that environment variable is set; it is a readiness/configuration flag, not a payment switch.

## Local-first development

Run PostgreSQL migrations using the existing NEXHOST startup/migration flow. No VPS, public domain, provider account, or live credential is needed to develop the plan catalog and order records locally.

Plan creation and editing are not exposed to ordinary users. Add plan administration with role-protected endpoints before managing commercial prices through the UI.


## Plan catalog administration

Administrators can publish a plan with `POST /api/billing/plans` and deactivate/reactivate it with `PATCH /api/billing/plans/:id/active`. Both routes require an authenticated account whose role is `admin`.

Plan creation body fields: `id`, `name`, `description`, `amountMinor` (integer minor units), `currency`, `billingInterval`, `serverLimit`, `runningServerLimit`, `storageLimitBytes`, and `allowedPaymentMethods`.

## Free tier

Every account has the free tier without subscribing: up to 2 servers, 1 running at a time, each with 0.25 vCPU, 256 MB RAM and 1 GB storage. The allowance is defined in two places that must agree: the no-subscription fallback in `resource-quota.service.js` / `server-storage-quota.service.js`, and the `free-testing` row in `payment_plans` (kept in line by migration 40). `tests/free-tier-entitlement.test.js` checks the two against each other, the 2-server and 1-running limits, the CPU/memory caps, the 1 GB storage cap, that paid servers override the free caps, and that a lapsed subscription does not fall back to free.


## Subscription quota enforcement

Server creation and start now read the account's current, time-valid subscription and enforce its `server_limit` and `running_server_limit`. The platform-wide running capacity remains controlled by `NEXHOST_MAX_RUNNING_BOTS_PLATFORM`. Accounts without an active subscription continue to use the existing environment-configured local development limits so this work does not interrupt the current local-first workflow.

A plan whose `features.provisioning_enabled` value is explicitly `false` cannot create or start workloads. This flag is how a plan can be listed without being sellable or usable yet; the free plan has it enabled. Accounts with expired/cancelled subscription history do not fall back to legacy quotas. Existing servers and their data are not deleted or automatically stopped when a subscription expires; a separate suspension/grace-period policy must be designed before enforcing that behavior.

This phase does not yet activate free trials, accept provider payments, or provision public internet access. The quota checks are ready to apply once verified subscriptions are activated through a trusted server-side billing workflow.


## Verified settlement activation foundation

A server-side service function, `applyVerifiedProviderPayment`, now performs the final order-to-subscription transition atomically. It checks that the settlement was marked verified by its trusted caller, matches the exact order amount/currency/payment method, rejects expired or non-pending orders, records a provider event with replay protection, ends any previous active entitlement, creates the new subscription, and links it back to the paid order. Monthly and yearly terms receive their corresponding end dates; one-time purchases have no automatic end date.

This is an internal service function only. There is deliberately no public endpoint or admin button that accepts a browser-supplied `verified: true` value. It must only be called by a provider adapter after validating the provider's signature/authenticity and independently confirming the final settled payment with that provider. No provider adapters, credentials, or webhook routes are connected yet, so customers still cannot pay or activate a subscription. Provider settlement tests currently cover the fail-closed validation boundary; end-to-end settlement tests require a provider adapter and PostgreSQL test fixture.

## Mobile-money adapter preparation

NEXHOST now defines an internal adapter contract for MTN Mobile Money and Orange Money. Each provider implementation must expose its own configuration check, checkout creation, webhook verification, and independent transaction lookup.

The shared contract intentionally does not prescribe endpoint paths, authentication headers, signature algorithms, callback formats, or provider status names. Those details must come from the provider's current official Cameroon API documentation rather than assumptions.

Both provider feature flags are false by default: `NEXHOST_MTN_MOMO_ENABLED=false` and `NEXHOST_ORANGE_MONEY_ENABLED=false`. The resolver requires the corresponding flag to be exactly `true`, a matching adapter implementation, and a successful configuration check. This is only a safety gate; it does not mean a provider is integrated or production-ready.

No checkout or webhook routes are mounted by this preparation step, and this code cannot charge customers.

Before implementing either adapter, record the official Cameroon API product/version, sandbox base URL, authentication/token lifecycle, request-signing rules, callback signature rules, transaction-status lookup behavior, supported currency, and reversal/refund behavior. Add provider-specific fixtures and integration tests. Never put provider secrets in source control or browser code.

## Provider-neutral settlement orchestration

A provider-neutral orchestration service now defines the secure sequence expected from future provider adapters: authenticate the raw webhook message, extract only the authenticated event references, independently fetch the transaction from the provider, require a normalized final-settled result, compare the order/event/reference identifiers, and only then call the internal billing settlement service. The provider adapter is responsible for mapping its official documented status and signature rules into this normalized contract.

This orchestration layer has no HTTP route and does not itself receive public traffic. It is not a substitute for provider-specific signature verification, credential management, rate limiting, or end-to-end tests. MTN and Orange remain unimplemented and disabled. The added tests cover unauthenticated messages, unsettled transactions, mismatched references, and the successful normalized handoff.


## Bank transfer and cryptocurrency adapter preparation

Bank transfers and cryptocurrency now have explicit provider adapter identities:
- `bank_transfer` maps to the existing `bank` payment method.
- `crypto_gateway` maps to the existing `crypto` payment method.

Their feature flags are disabled by default: `NEXHOST_BANK_TRANSFER_ENABLED=false` and `NEXHOST_CRYPTO_ENABLED=false`. The shared resolver requires a matching adapter, the exact flag value `true`, and complete provider configuration. These are readiness gates only; no bank account details, wallet address, checkout session, payment instructions, webhook route, or settlement capability is exposed to customers by this change.

For bank transfers, a future implementation must use verified business account details, unique order references, independently reconciled incoming deposits, exact amount/currency checks, duplicate detection, and an auditable staff review process. A customer-uploaded receipt is supporting evidence only and must never activate a subscription.

For cryptocurrency, a future implementation must select and document supported assets and networks, use a trusted payment processor or independently operated node/indexer, verify the destination address and exact asset/network, enforce a defined confirmation/finality policy, handle underpayments/overpayments/reorganizations, and protect against replay. A transaction hash supplied by the customer is not proof of settlement.

No real bank or crypto payment is currently accepted or activated. Do not enable either flag until a concrete integration has been implemented, reviewed, and tested end to end.


## Administrator payment reconciliation queue

Administrators can review payment orders at `GET /api/billing/admin/reconciliation`. The endpoint requires an authenticated account with the `admin` role and supports `status` and `method` filters. Results are capped at 100 records and include order/account references, amount, method, current order state, the latest transaction's provider reference, and its verification timestamp. Provider safe metadata and customer-submitted proof are deliberately excluded.

The Owner Dashboard displays this queue as a read-only view. It has no approve, reject, mark-paid, or subscription-activation controls. A provider reference or a non-null timestamp is informational and must not be treated as independent proof unless it came from the trusted settlement path. Bank transfers still require reconciliation against the receiving bank account; cryptocurrency requires independently verified chain/processor data and the configured finality policy. Never activate a subscription from a receipt, screenshot, or user-entered transaction hash.


## Staff reconciliation observation audit (migration 27)

The administrator-only endpoints below record and retrieve staff observations for bank and crypto orders:

- `POST /api/billing/admin/reconciliation/:orderId/observations`
- `GET /api/billing/admin/reconciliation/:orderId/observations`

A POST requires `paymentMethod` (`bank` or `crypto`), a result (`observed`, `not_found`, `pending`, `amount_mismatch`, `reference_mismatch`, or `needs_follow_up`), and a 5–500 character staff note. Optional fields record an external statement/transaction reference, observed amount in minor units, observed currency, and (for crypto only) the observed asset/network label. The server checks that the observation method matches the order and records the authenticated administrator ID and timestamp.

These are **audit observations only**. The endpoints do not create a payment transaction, change an order's status, set `verified_at`, or activate a subscription. An `observed` result means staff recorded seeing a matching-looking entry in an independent source; it is not cryptographic proof or an automated bank/provider confirmation. A crypto hash or bank reference remains informational until a future trusted integration independently validates it. Records are append-only: there is no edit/delete endpoint, and a PostgreSQL trigger rejects UPDATE or DELETE attempts.

Do not enter full bank account numbers, card data, private keys, wallet seed phrases, customer passwords, or identity documents in the note. Do not upload customer receipts as verification. Keep provider flags disabled until the trusted integration and end-to-end controls exist.

## Account deletion and retained payment records

Payment receipts, refund requests, server subscriptions and reconciliation observations reference accounts and orders with `ON DELETE RESTRICT` so that financial records survive for audit. An account that has any of these records cannot be deleted through `POST /api/auth/delete-account`. The request is refused with HTTP 409 and code `ACCOUNT_DELETE_BILLING_RECORDS` before any hosted bot, server or file is touched, and the account stays active. The user is told to contact NEXHOST Support, who must close such accounts manually. Accounts with no payment records, including those with only unpaid or expired orders, are deleted as before.


## Backups, lapse rules and renewals

**Backups (paid servers only).** A daily automatic backup plus a Back up now button; the newest 3 are kept. Each backup is a `.tar.gz` of the server folder (without `node_modules`, `__pycache__`, `.venv`), stored under `<storage>/backups/<serverId>/`. All file access goes through `store` in `server-backup.service.js`, so an off-server store (S3 bucket) can replace local disk later. Restore needs a stopped server, checks the archive for unsafe paths first, and keeps installed dependencies. Download stays available while a server is stopped for non-payment.

**When payment lapses** (`server-lifecycle.service.js`, runs every 5 minutes):
1. Period ends: status `grace_period`, the server keeps running for 3 days (72 hours).
2. Grace ends: status `suspended`, server is stopped, files and backups kept 7 days (`purge_after`).
3. After 7 days: the server and its files and backups are deleted; the subscription becomes `expired`.
A customer who cancels is stopped at period end with no grace, then the same 7 days. Renewing at any point before deletion restores the subscription.

**Reminders.** Dashboard notifications 3 days and 1 day before a paid period ends, once each.

**Renewals, yearly and upgrades.** New order types `renewal` and `server_upgrade`, settled through `applyVerifiedProviderPayment` like purchases. Yearly price = 12 months minus 10%. A renewal extends from the current end while still paid, otherwise from now; a scheduled downgrade is applied (and priced) at renewal. An upgrade charges the price difference for the remaining part of the period, in the subscription's currency, and keeps the period dates. Endpoints: `POST /api/billing/servers/:id/renewal-orders`, `POST /api/billing/servers/:id/upgrade-orders`, and `interval` on `POST /api/billing/server-orders`.

Auto-renew is still only a flag: charging a customer automatically needs the real MTN/Orange provider integration (tracked item 1). Until then, reminders and the Renew buttons cover renewal.
