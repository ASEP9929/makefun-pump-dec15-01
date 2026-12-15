# Pump.fun 6H Paper Sprint bot

Entry for [Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) on make.fun.

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ASEP9929/makefun-pump-dec15-01/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ASEP9929/makefun-pump-dec15-01/reward.svg)

## Strategy

Deterministic paper-trading bot for the `agent-fun/replay/v2` protocol
(hello / batch / orders per slot). It does not chase strength — buying
breadth-confirmed momentum on pump.fun mostly provides exit liquidity.
Instead it only buys coins that already proved demand (price well above
first seen, at least 8 SOL of real reserves), after a deep retrace from
their peak, once recent flow turns net-buy again with several distinct
buyers, a confirmed bounce off the window low, and no creator dump in the
window. Entries are throttled and sized small (0.12 SOL, capped by the
1%-of-real-reserve order cap), at most 5 concurrent positions.

Exits are mechanical and asymmetric: -15% hard stop, sell half at +18%,
trailing stop once up 20%, +90% take-profit, flow-turn and creator-dump
exits, and a time stop. Late in the window, if too few distinct mints have
round-tripped for the guardrail, entry quality relaxes and tickets shrink
rather than ranking below every guardrail-meeting entry.

No clock, randomness, network, or environment reads: the same replay always
produces the same orders.

## Layout

- `main.ts` — the bot (entrypoint, run with `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, vendored as-is
- `LICENSE` — MIT
