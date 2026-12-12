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

Migration 25 inserts a `free-testing` catalog entry with one server slot and one running slot. It is explicitly marked `provisioning_enabled: false`; it is a catalog placeholder, not an active free hosting entitlement. Plan-based quota enforcement and trial provisioning are a separate implementation step.
