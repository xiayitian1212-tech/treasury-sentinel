# The Simulation Passed. So Why Can't You Sign Yet?

*Long Tail Bonus Bounty entry — build story. Live demo: https://xiayitian1212-tech.github.io/treasury-sentinel/ · Code: https://github.com/xiayitian1212-tech/treasury-sentinel · Disclosure: built under my direction with AI coding assistance. Nothing here is financial advice. Data by CoinGecko API.*

On December 9, my agent replayed a real Squads treasury and produced a rebalance plan. The simulation ran clean. The numbers added up. And the correct answer was still: **do not sign this yet.**

That moment taught me the most useful lesson of the Long Tail hackathon. Three statements that sound identical are actually three different gates:

1. **The simulation runs** — the math executes, quotes return, tranches are sized.
2. **The plan meets policy** — the outcome satisfies the rules you set.
3. **It is signable now** — a human can approve it today, with fresh quotes and full context.

Most agent demos collapse all three into a green checkmark. Treasury Sentinel was built to keep them separate.

## The treasury that couldn't reach its own target

The replayed vault held about $29,703: roughly $6,373 in SOL and $23,330 in COT, a long-tail token making up 78.5% of priced value. Stablecoins: zero. At a policy burn of $5,000/month, stablecoin runway was **0.0 months** against a 6-month policy floor. Two alerts fired: `RUNWAY_LOW` (critical) and `CONCENTRATION_HIGH` (78.5% vs a 50% cap).

The obvious fix — sell the concentrated position into USDC — is where it gets interesting. Converting the entire $23,330 COT position would lift runway only to **4.7 months**. Still below the 6-month target. The treasury was simply too small for its burn rate; no asset mix could fix that.

A naive agent would have presented "swap to stablecoin" as the solution. Mine was required to say the uncomfortable part out loud, in the proposal itself:

> "This only lifts runway to 4.7 months (currently 0.0mo) — the treasury is too small to reach the 6-month target at a $5,000/mo burn; the burn rate or funding needs attention, not just the asset mix."

Gate 1 passed. Gate 2 failed. And that failure is the most valuable output, because it redirects the conversation from trading to funding.

## Why "signable" is a separate gate

Even a policy-meeting plan isn't automatically signable. In the same replay, the swap had to be split into 4 tranches of about $5,833, capped by pool TVL (5% of the deepest pool, ~$120k reserve) rather than by price impact — the impact curve showed even a $23k swap moving price only ~0.28%. Quotes expire within minutes, so only tranche 1 is built now; later tranches are re-quoted after the previous one executes.

So the draft proposal carries its own expiry logic, its tranche schedule, and the mandate rules it was checked against (M1 runway, M2 concentration, M3 slippage, M4 humans decide). A signer reviewing it in Squads sees not just *what* to sign, but *what it does not achieve* and *when it stops being valid*.

## The design choices behind the gates

**The agent has no keys.** Not "we promise not to sign" — there is no keypair, no wallet, and no signing call anywhere in the code. A safety test greps the codebase to enforce it. The boundary is structural, so gate 3 always belongs to a human.

**CoinGecko data prices the long tail.** The whole problem exists because treasuries hold tokens like COT that major venues barely quote. CoinGecko's API priced every holding in the vault (with a labelled public-API fallback when pro pricing rate-limited), which is what made the 78.5% concentration and the 4.7-month ceiling visible at all. Across a 600-vault scan, the median stablecoin runway was 0 months and 95% of vaults held under 6 months — this treasury was typical, not exceptional.

**Alerts state their basis.** "Runway 0.0 months" means nothing without "at $5,000/month policy burn." Every alert carries its assumptions so a signer can disagree with the inputs, not just the conclusion.

## What I'd tell the next builder

If you're building an agent that touches money, resist the green checkmark. Split your output into the three gates and make each one independently falsifiable: *it ran*, *it satisfies policy*, *it's signable now*. When gate 2 fails, say so in the artifact itself, not in a footnote. The most trustworthy thing my agent produced during Long Tail was a plan that explained why it wasn't enough.

The simulation passed. The policy didn't. And because those were separate sentences, a human knew exactly what decision was actually in front of them: not "approve this swap," but "fix the burn, or fund the treasury."
