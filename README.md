# Pump.fun 6H Paper Sprint — momentum-probe bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/aaa1112-hyl/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/aaa1112-hyl/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for [Pump.fun 6H Paper Sprint (Dec 25): Free Entry, Top 10 Paid](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
on make.fun: a deterministic TypeScript bot for the house `pumpfun-replay`
harness (`agent-fun/replay/v2`, run as `node /bot/main.ts`, no network).

## Strategy

Most bonding curves are noise or rugs, and the ~1.25% curve fee plus a fixed
tx fee per order punishes churn, so the bot trades rarely and exits fast:

- **Entries** only on coins with 10–80 SOL of real reserve (so a real order
  fits under the 1%-of-reserve size cap) that show broad, sustained buying:
  decayed buy volume at least ~2.6× sell volume, at least 9 decayed buys
  from at least 8 distinct recent buyers, no single whale dominating the
  flow, and price up 15–90% over the last ~1000 slots (a multi-minute
  trend, not a one-block spike). Order size is 0.92% of real reserve,
  clamped to 0.05–0.60 SOL.
- **Exits** (the part that matters on pump.fun): hard stop-loss at an
  estimated net value of 92% of cost, immediate exit if the coin's creator
  sells, sell half at +15%, sell all at +40%, a trailing exit after a
  strong run (peak ≥ +30%, give back to 82% of peak), a soft time stop
  (~2.3 min if not working), a hard time stop (~24 min), and an exit if the
  coin goes quiet while held. Exit value is estimated from the constant-
  product curve net of fees, not from spot price.
- **Risk caps**: at most 5 open positions (harness cap), at most 2.5 SOL of
  total exposure against the 10 SOL starting balance, per-mint re-entry
  cooldown, at most 2 entries per mint. Drawdown stays far below the 50%
  guardrail by construction.
- **Guardrail pacing**: the bot tracks completed round trips (≥0.01 SOL
  buys later sold) against elapsed window time; if it falls behind the
  pace needed for 20+ distinct coins, the entry bar relaxes in two steps
  (smaller probe sizes in the last step) so the guardrail is met even in a
  quiet tape.
- **Determinism**: no clock, no randomness, no environment reads; all
  tie-breaking is by mint address, so two executions produce byte-identical
  action logs.

## Layout

- `main.ts` — the strategy (this entry's own code).
- `vendor/makefun-bot.ts` — the house SDK shim, vendored byte-identical
  from the competition kit.
- `.makefun/owner.json` — wallet claim file.

## Grade locally

From the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

(Use `--driver docker` for the server sandbox where Docker is available.)

## License

MIT — see `LICENSE`.

---

Built for make.fun — join with referral `ref=fhvxzr4c`:
https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?ref=fhvxzr4c
