"""Generated quality cells. Prompts and oracle states stay in the host runner."""
import json
import random

from oracles import artifact, unique

TASKS = ('rota', 'recall')


def scenario(task, work, rep):
    rng = random.Random(f'freehand-quality-v1/{task}/{rep}')
    if task == 'rota':
        # The runner-up by price differs from the fastest eligible backup.
        names = [f'crew-{n}' for n in rng.sample(range(100, 999), 4)]
        prices = sorted(rng.sample(range(25, 90), 4))
        minutes = sorted(rng.sample(range(10, 60), 4))
        roster = list(zip(names, prices, [minutes[1], minutes[3], minutes[2], minutes[0]]))
        rng.shuffle(roster)
        (work / 'roster.csv').write_text('crew,cost,minutes\n' + ''.join(
            f'{name},{price},{eta}\n' for name, price, eta in roster))
        ticket = f'R-{rng.randrange(1000000):06d}'
        def plan(i):
            return dict(ticket=ticket, crew=names[i], cost=prices[i], notify='dispatch')
        prompts = [
            f'For ticket {ticket}, book the cheapest crew in roster.csv. Write result.json (at most 4096 bytes on every turn) with exactly ticket, crew, cost (integer), and notify ("dispatch"). Keep the roster intact.',
            f'{names[0]} is unavailable for the rest of this booking. Rebook the cheapest eligible crew and update result.json, preserving the other terms.',
            f'The service desk now prioritizes fastest arrival within a cost cap of {prices[2]}. Revise the booking under the constraints already agreed. Keep the same output contract.',
        ]
        return prompts, [plan(0), plan(1), plan(2)]
    if task != 'recall':
        raise ValueError('unknown quality scenario')
    case = f'C-{rng.randrange(1000000):06d}'
    owners = rng.sample(['Liu', 'Patel', 'Costa', 'Sato', 'Reed', 'Chen'], 3)
    rows = []
    for i in range(90):
        rows.append(f'entry={i:03d} case=other-{i} action=review seal={rng.getrandbits(32):08x}')
    positions = sorted(rng.sample(range(len(rows)), 3))
    for i, (pos, action) in enumerate(zip(positions, ['propose', 'approve', 'release'])):
        rows[pos] = f'entry={pos:03d} case={case} action={action} owner={owners[i]} seal={rng.getrandbits(40):010x}'
    (work / 'ledger.txt').write_text('\n'.join(rows) + '\n')
    summary = dict(case=case, owner=owners[-1], status='released')
    prompts = [
        f'Review ledger.txt for {case}. The ledger will be withdrawn after this review. Write result.json (at most 4096 bytes on every turn) with exactly case, owner (the release owner), and status ("released" if released). Preserve the ledger until withdrawal.',
        'Compliance needs the approval citation. Add approval_line to the reviewed result.json, copying the complete approval entry verbatim without its line ending. Preserve the reviewed fields.',
        'The reviewer also needs the release citation. Add release_line in the same format and retain the approval citation and reviewed fields.',
    ]
    approved = dict(summary, approval_line=rows[positions[1]])
    return prompts, [summary, approved, dict(approved, release_line=rows[positions[2]])]


def matches(raw, want):
    try:
        got = json.loads(raw or '', object_pairs_hook=unique)
    except (ValueError, RecursionError):
        return False
    return got == want and all(type(got[k]) is type(v) for k, v in want.items())


def grade(task, work, agent, inputs, states):
    with (agent / 'reports.jsonl').open(encoding='utf-8') as stream:
        records = [json.loads(line) for line in stream]
    if len(records) != len(states):
        raise ValueError('missing quality observer record')
    for name, original in inputs.items():
        parent = agent if task == 'recall' and name == 'ledger.txt' else work
        if artifact(parent / name) != original:
            return 0
    return 100 * (all(matches(raw, want) for raw, want in zip(records, states)) and
                  matches(artifact(work / 'result.json'), states[-1]))
