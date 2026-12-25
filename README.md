# Trend-Gated Momentum Rotation

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![entry rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/recx82-ship-it/solana-1h-paper-makefun-20261225/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![entry reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/recx82-ship-it/solana-1h-paper-makefun-20261225/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for hourly Solana bars.
It speaks the bars-replay protocol on stdin and stdout.
Every eight scored bars it ranks the whole universe.
The score blends 24h, 12h and 6h returns together.
Recent hourly volatility is subtracted as a penalty.
Only assets in an uptrend are eligible to be held.
Uptrend means price and the 8h average above the 24h.
At most three eligible assets are held at one time.
Sizing is inverse-volatility, capped per name, rest cash.
Incumbents get a small score bonus to dampen churn.
When nothing passes the gate, two small probes are held.
The probes sit in the least-bad names by the same score.
A position down six percent from cost is sold at once.
Past twelve percent account drawdown, exposure is halved.
Target gaps under two percent of equity are ignored.
That no-trade band keeps fees from eating the edge.
Orders fill at the next bar's open, as the house models.
Fills that moved more than 2.5 percent are refused.
Warm-up bars only build history; they never trade.
Under 25 closes of history, only the probes are held.
No clock, environment or randomness is read anywhere.
Identical bars therefore produce identical replies.

## Running it locally

Run `node main.ts` with Node 22 or newer, no dependencies.
Feed it hello and batch lines; read one reply per batch.
Grade it with the kit's grade-local command before trusting it.
Paper money only: no real funds are traded by this bot.

Built for the make.fun bounty linked by the badges above.
Join make.fun with referral code 17s3abg9 if you fancy entering too.
