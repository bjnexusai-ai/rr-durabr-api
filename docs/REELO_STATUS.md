# Reelo integration status (9 Dec 2026)
Reference: https://incredible-medovik-84994b.netlify.app/  Staging host: https://capture-dev.reelo.io

## Done
- `src/reelo.js`: all 10 POS endpoints. Tested against FAKE replies only; not yet run against Reelo staging from this branch.
- `tools/reelo-staging.mjs`: manual staging test (lookup, capture, otp, redeem, revert).
- Already wired before this: balance lookup (`POST /api/loyalty/lookup`). `LOYALTY_PROVIDER` is still "none" in wrangler.toml.

## Earning (built, OFF)
`src/loyaltyearn.js`, run by the 10-minute cron. Switch on: `REELO_DOMAIN`, secrets `REELO_VENDOR_ID`, `REELO_MR_MERCHANT_ID`,
`REELO_MR_CUSTOMER_KEY`, then `LOYALTY_PROVIDER=reelo` and `LOYALTY_EARN_LIVE=true`.
BEFORE switching on: confirm Rista does not already send bills to Reelo. (RR- order id accepted on staging 9 Dec.)

## Not done
- Refund after an order is CONFIRMED: reverse points by hand.
- Redemption at checkout (not in contract v1.1). Staging OTP was never delivered.
- `/verify` endpoint. Website screens (rr-durbar repo) not checked.
- Staging: revert confirmed 9 Dec (452 -> 400).

## Ask Reelo
1. Bill mobile: plain 10 digits works (staging 9 Dec, 400 -> 452). With 91, Reelo said success but added nothing: ask why (txn RRTEST1796787026547).
2. Is /verify (they call us) needed for a website integration? How is that call authenticated?
3. Is the field `number_of_people` (reference) or `number_of_pepole` (older docs)?
4. Is OTP `points` a number (reference)? 
5. Production base URL, and the auth-key for payment types if we need it.
