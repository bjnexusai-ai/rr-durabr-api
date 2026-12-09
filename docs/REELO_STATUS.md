# Reelo integration status (9 Dec 2026)
Reference: https://incredible-medovik-84994b.netlify.app/  Staging host: https://capture-dev.reelo.io

## Done
- `src/reelo.js`: all 10 POS endpoints. Tested against FAKE replies only; not yet run against Reelo staging from this branch.
- `tools/reelo-staging.mjs`: manual staging test (lookup, capture, otp, redeem, revert).
- Already wired before this: balance lookup (`POST /api/loyalty/lookup`). `LOYALTY_PROVIDER` is still "none" in wrangler.toml.

## Not wired (decide first)
- Capture Bill after payment: only if Rista does NOT already send bills to Reelo (else double points).
- Redemption at checkout: not in API contract v1.1; the quote total would have to include the discount.
- `/verify` endpoint: not built.

## Ask Reelo
1. Bill mobile: plain 10 digits works (staging 9 Dec, 400 -> 452). With 91, Reelo said success but added nothing: ask why (txn RRTEST1796787026547).
2. Is /verify (they call us) needed for a website integration? How is that call authenticated?
3. Is the field `number_of_people` (reference) or `number_of_pepole` (older docs)?
4. Is OTP `points` a number (reference)? 
5. Production base URL, and the auth-key for payment types if we need it.
