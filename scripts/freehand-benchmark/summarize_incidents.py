"""Compare complete incident pairs offline at the published 2026-12-21 test rates."""
import argparse
import json
from pathlib import Path

from incidents import MODELS, NATIVE, records
from measure import COUNTERS, require

# USD/M: standard short-context GPT pricing and off-peak DeepSeek pricing.
# No separate cache writes were reported by either relay in these fixtures.
RATES = {
    MODELS[0]: dict(input=2, cacheRead=0.10, output=10),
    MODELS[1]: dict(input=0.15, cacheRead=0.003, output=0.60),
}


def price(row):
    model = row['model']
    rates = RATES[model]
    require(not row['cacheWrite'], 'separate cache writes require different prices')
    if 'trace' not in row:
        require(not row.get('window') and (model != MODELS[0] or row['peak'] <= 272_000),
                'per-request counters required for pressure tests and long GPT contexts')
        return {k: row[k] * v / 1e6 for k, v in rates.items()}
    calls = row['trace']
    require(len(calls) == row['requests'] > 0 and all(len(call) == 3 and
            all(type(t) is int and t >= 0 for t in call) for call in calls), 'invalid request trace')
    require([sum(column) for column in zip(*calls)] == [row[k] for k in rates] and
            max(i + c for i, c, _ in calls) == row['peak'], 'counter mismatch')
    totals = dict.fromkeys(rates, 0.)
    for call in calls:
        # Long rates apply to the whole request, not just tokens above 272K.
        unit = (4, .20, 15) if model == MODELS[0] and sum(call[:2]) > 272_000 else rates.values()
        for k, tokens, rate in zip(rates, call, unit, strict=True):
            totals[k] += tokens * rate / 1e6
    return totals


def summarize(rows):
    groups = {}
    for row in rows:
        model, arm, seed = row['model'], row['arm'], row['seed']
        require(model in RATES and row['effort'] == 'high', 'unsupported model or effort')
        window, burst = row.get('window'), row.get('burst', False)
        require(not burst or (window == NATIVE[model] and not row['explicit']), 'invalid burst profile')
        require(all(type(row[k]) is int and row[k] >= 0 for k in COUNTERS)
                and sum(row[k] for k in RATES[model]) == row['totalTokens'], 'invalid usage counters')
        require(len(row['steps']) == (2 if burst else 4 if row['explicit'] else 10)
                and all(type(x) is bool for x in row['steps']), 'invalid step results')
        pairs = groups.setdefault((model, row['explicit'], window, burst), {})
        pair = pairs.setdefault(seed, {})
        require(arm in ('pi', 'amox') and arm not in pair, 'duplicate or unknown arm')
        pair[arm] = row
    require(groups, 'no benchmark records')
    results = []
    for (model, explicit, window, burst), pairs in groups.items():
        require(all(set(pair) == {'pi', 'amox'} for pair in pairs.values()), 'incomplete pair')
        rates = RATES[model]
        totals, costs = {}, {}
        for arm in ('pi', 'amox'):
            cells = [pair[arm] for pair in pairs.values()]
            counts = {k: sum(cell[k] for cell in cells) for k in (*COUNTERS, 'requests', 'wall_s')}
            counts['wall_s'] = round(counts['wall_s'], 3)
            steps = [step for cell in cells for step in cell['steps']]
            prices = [price(cell) for cell in cells]
            costs[arm] = {k: sum(p[k] for p in prices) for k in rates}
            totals[arm] = dict(**counts, passed=sum(steps), steps=len(steps),
                               peak=max(cell['peak'] for cell in cells),
                               estimated_usd=round(sum(costs[arm].values()), 9))
        base, candidate = totals['pi'], totals['amox']
        change = {k: round(100 * (candidate[k] / base[k] - 1), 2) if base[k] else None
                  for k in ('totalTokens', 'estimated_usd', 'wall_s')}
        delta = {k: round(costs['amox'][k] - costs['pi'][k], 9) for k in rates}
        results.append(dict(model=model, effort='high', explicit=explicit, window=window, burst=burst, seeds=sorted(pairs),
                            **totals, change_pct=change, delta_usd=delta))
    return results


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('paths', nargs='+', type=Path)
    args = parser.parse_args()
    print(json.dumps(summarize(row for path in args.paths for row in records(path)), indent=2))
