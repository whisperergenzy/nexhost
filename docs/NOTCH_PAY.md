# Notch Pay (MTN MoMo and Orange Money)

Adapter: `server/services/payment-providers/notch-pay.adapter.js`. It provides two adapters, `mtn_momo` (channel `cm.mtn`) and `orange_money` (channel `cm.orange`), so each keeps its own enable flag.

**Status:** wired. Customers start a payment with `POST /api/billing/orders/:orderId/mobile-money` (`provider`: `mtn_momo` or `orange_money`, `phone`). Notch Pay confirms by calling `POST /api/webhooks/notch-pay`. Both enable flags stay `false` until a sandbox purchase passes through the app.

**Order link:** Notch Pay does not return our order ID, so the reference is saved in `payment_transactions` (status `pending`) when checkout starts, and looked up from there on webhook and status checks.

**Confirmed in sandbox (Termux):** create returns `transaction.reference`; prompt call returns `processing`; status returns `complete` (MTN success number) or `failed` (insufficient-funds number). Amount and currency come back as `amount` and `currency`.

**Keys** (from the Notch Pay Business suite, Settings > API Keys, test mode):
- `NOTCH_PAY_PUBLIC_KEY` (`pk_test_…`), sent as `Authorization`
- `NOTCH_PAY_PRIVATE_KEY` (`sk_test_…`), sent as `X-Grant`
- `NOTCH_PAY_HASH_KEY` (`hsk_test_…`), verifies webhooks (HMAC SHA-256 of the raw body, hex, in `x-notch-signature`)

All three must share one mode. Mixing test and live keys disables the adapter.

**Flow**
1. `POST /payments` with the order amount and `merchant_reference` = our order ID; receive a reference.
2. `POST /payments/{reference}` with `channel` and `data.phone`; the customer gets a prompt on their phone.
3. Webhook arrives; its signature is checked, then the payment is re-read with `GET /payments/{reference}`.
4. Only `transaction.status === "complete"` settles. The settlement service rechecks amount, currency and order.

**Test numbers (sandbox, MTN):** `+237670000000` success, `…001` insufficient funds, `…002` other failure, `…003` timeout, `…004` cancelled. Vary numbers and amounts; repeated identical payments can trigger fraud checks.

**Unconfirmed against live Notch Pay (check in the first sandbox run):**
- The webhook payload field names (`data.reference` is assumed). The adapter fails closed if it differs.
- Notch Pay does not echo `merchant_reference`, so the order link above is used instead.
- Whether webhooks hash the raw body (we assume yes, as the Python and PHP examples do).
