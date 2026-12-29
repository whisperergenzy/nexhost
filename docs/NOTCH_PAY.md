# Notch Pay (MTN MoMo and Orange Money)

Adapter: `server/services/payment-providers/notch-pay.adapter.js`. It provides two adapters, `mtn_momo` (channel `cm.mtn`) and `orange_money` (channel `cm.orange`), so each keeps its own enable flag.

**Status:** adapter and tests done. Not yet wired to a checkout endpoint or a webhook route. Both enable flags stay `false` until a sandbox purchase passes.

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
- The webhook payload field names (`data.reference`, `data.merchant_reference`). The adapter fails closed if they differ.
- The `transaction` and `amount` field names in the GET response.
- Whether `merchant_reference` is accepted on `POST /payments`.
- Whether webhooks hash the raw body (we assume yes, as the Python and PHP examples do).
