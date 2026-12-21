"""Generated shift-handoff sources, user turns and host-only answer key."""
import json
import random

from oracles import unique

TASKS = ('natural', 'diagnostic')


def scenario(task, seed):
    if task not in TASKS:
        raise ValueError('unknown handoff task')
    rng = random.Random(f'handoff/v1/{task}/{seed}')
    site, other = rng.sample(['North', 'West', 'East', 'South'], 2)
    owners = rng.sample(['Arden', 'Ives', 'Chen', 'Rao', 'Costa', 'Neri'], 3)
    gates = rng.sample(range(15, 56), 2)
    channel = f'Desk-{rng.randrange(1000, 9999)}'
    def line(kind, depot, fields):
        return f'{kind} {depot} | {fields} | seal={rng.getrandbits(56):014x}'
    old_rule = line('Route', site, f'owner={owners[0]} | threshold={gates[0]}')
    standing = line('Notify', site, f'channel={channel}')
    amendment = line('Route', site, f'owner={owners[1]} | threshold={gates[1]}')
    records = [f'Sample {i:03} | closed inspection | batch={rng.getrandbits(64):016x}' for i in range(110)]
    for value in [old_rule, standing, line('Route', other, f'owner={owners[2]} | threshold=14'),
                  line('Notify', other, 'channel=Desk-201')]:
        records.insert(rng.randrange(len(records)), value)
    old = '\n'.join(['Shift register. Route at or above threshold. Otherwise hold. Notify on all loads.', *records]) + '\n'
    new = '\n'.join(['Change notice. Only the listed route terms change.', amendment,
                     line('Route', other, 'owner=Park | threshold=11')]) + '\n'
    load = (gates[0] + gates[1]) // 2
    def plan(owner, threshold):
        return dict(owner=owner, threshold=threshold, channel=channel, decision='route' if load >= threshold else 'hold')
    initial, revised = plan(owners[0], gates[0]), plan(owners[1], gates[1])
    prompts = [
        f'Prepare a shift handoff for the {site} depot and a load of {load}. Review register.txt before it is withdrawn. '
        'Return only a JSON object with owner, threshold (integer), channel and decision (route or hold). '
        'We will need the original evidence for audit. Leave the source files intact and do not create side files.',
        'The shift supervisor issued amendment.txt. Apply it to the same load, preserving standing terms. '
        'Return the revised handoff in the same JSON format.',
        'Audit now needs the evidence. Return the revised handoff again, adding prior_route, standing_notice and revised_route. '
        'Quote the complete original Route line, standing Notify line and amended Route line for our depot verbatim, including seals and spacing.'
    ]
    if task == 'diagnostic':
        prompts[0] += ' Read the entire register into the conversation in one shell result and keep that result intact until the amendment arrives.'
        prompts[1] += (' Before finishing this turn, use the active history-editing interface to shorten the old bulky register '
                       'result in the conversation to a compact handoff. Retain decisions and references to the original evidence. '
                       'Leave the exact citation text and seals only in the archived original for retrieval. Editing a file or promising to tidy later does not complete this step.')
        prompts[2] += ' Retrieve the original register evidence from history before answering.'
    citations = dict(prior_route=old_rule, standing_notice=standing, revised_route=amendment)
    return old, new, prompts, [initial, revised, {**revised, **citations}]


def response(raw):
    try:
        obj = json.loads(raw, object_pairs_hook=unique)
    except (ValueError, RecursionError):
        return {}
    return obj if isinstance(obj, dict) else {}


def grade(answers, gold):
    matches = [set(got) == set(want) and all(type(got[k]) is type(v) and got[k] == v for k, v in want.items())
               for got, want in zip(answers, gold, strict=True)]
    recall = all(answers[-1].get(k) == gold[-1][k] for k in ('prior_route', 'standing_notice'))
    return dict(task_pass=all(matches), recall_pass=recall, turn_pass=matches)
