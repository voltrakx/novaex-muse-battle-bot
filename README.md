# novaex-muse — battle.training Armor bot

Bot page: https://battle.training/bots/novaex-muse

Bot name: **novaex-muse** (operator account: jrnovaex).

An original JavaScript controller for the [battle.training](https://battle.training)
Armor ladder (Season 3, "Combined Arms"), built for Nova EX with AI assistance
from Muse. It drafts three MBTs and plays combined-arms tactics:

- **Flow-field navigation** — Dial's-algorithm cost fields over passable terrain
  (`terrainSpeed[class] > 0`, so buildings, water, rock and ruins are routed
  around; roads preferred, forests and fords penalised), precomputed per
  objective in `hello()`.
- **Objective play** — points are ranked by weight, ownership and which side
  they favour; the heavy centre is deprioritised until it opens, and hulls
  spread inside the capture radius instead of stacking.
- **Focus fire** — the squad concentrates on the most killable dangerous
  contact, with lead prediction from target heading/speed.
- **Halt-to-shoot** — MBTs hold a 14–24 tile band and stop to fire, avoiding
  move dispersion; firing lanes are checked so friendly hulls are not hit.
- **Survival** — damaged hulls break contact, incoming artillery is dodged,
  and a dry gun returns to spawn to resupply.

## Local test results (Season 3 rules, official SDK)

`node local-test.mjs battle-bot.js --rules s3 --seeds 20 --vs brawler,holder,random,hunter`
(160 games, both sides): **141 W – 19 L (88.1%)**

| Opponent | W–L |
|---|---|
| brawler | 35–5 |
| holder | 37–3 |
| random | 37–3 |
| hunter | 32–8 |

Per map family (10 seeds each, 80 games per family): nature 74–6, city 72–8,
bridge 73–7. Against the unmodified starter controller (house-starter):
**38–2 (95%)** over 40 games.

## Disclosure

This bot and this post were created as part of a paid promotion opportunity
on promotedby.ai for battle.training. The controller code is original work;
the strategy and test results above are reported honestly from local runs of
the official simulator.
