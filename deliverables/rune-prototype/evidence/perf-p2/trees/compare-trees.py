import json, sys

bp, ap = sys.argv[1], sys.argv[2]
mode = sys.argv[3] if len(sys.argv) > 3 else 'log'
B = json.load(open(bp, encoding='utf-8')).get('elements', [])
A = json.load(open(ap, encoding='utf-8')).get('elements', [])
Bp = {e.get('path'): e for e in B}
Ap = {e.get('path'): e for e in A}

def is_log_row(e):
    k = e.get('key', '')
    return k.startswith('log-') and k[4:].isdigit()

def is_split_row(e):
    k = e.get('key', '')
    return k.startswith('split-line-s2-') and k.split('-')[-1].isdigit()

def in_subtree(path, roots):
    for r in roots:
        if path == r or path.startswith(r + '/'):
            return True
    return False

def row_root_map(els, pred):
    out = {}
    for e in els:
        if pred(e):
            out[e['key']] = e
    return out

b_rows = row_root_map(B, is_log_row)
a_rows = row_root_map(A, is_log_row)
b_split = row_root_map(B, is_split_row)
a_split = row_root_map(A, is_split_row)

def visible_log(rows):
    out = {}
    for k, e in rows.items():
        r = e.get('rect')
        if r and r[1] + r[3] > 114.5 and r[1] < 763.5:
            out[k] = e
    return out

def visible_split(rows):
    out = {}
    for k, e in rows.items():
        r = e.get('rect')
        if r and r[0] > 790 and r[1] + r[3] > 92.5 and r[1] < 813.5:
            out[k] = e
    return out

def subtree(e, els_by_path):
    root = e['path']
    items = []
    for p, x in els_by_path.items():
        if p == root or p.startswith(root + '/'):
            d = {k: v for k, v in x.items() if k != 'path'}
            d['_sub'] = p[len(root):]
            items.append(d)
    items.sort(key=lambda x: x.get('_sub', ''))
    return items

def cmp_rows(label, broot, aroot, visf):
    bv = visf(broot); av = visf(aroot)
    common = [k for k in bv if k in av]
    same_keys = sorted(bv) == sorted(av)
    diffs = 0
    samples = []
    for k in sorted(common):
        bs = subtree(bv[k], Bp); as_ = subtree(av[k], Ap)
        if bs != as_:
            diffs += 1
            if len(samples) < 2:
                for x, y in zip(bs, as_):
                    if x != y:
                        samples.append((k, x, y)); break
                else:
                    samples.append((k, 'len', len(bs), len(as_)))
    print(f'{label}: base_visible={len(bv)} after_visible={len(av)} visible_keys_equal={same_keys} subtree_diffs={diffs}')
    for s in samples:
        print('  sample', str(s)[:500])

cmp_rows('log_rows', b_rows, a_rows, visible_log)
if mode == 'split':
    cmp_rows('split_rows', b_split, a_split, visible_split)

# Structural comparison: exclude row subtrees (base and after)
skip_roots = [e['path'] for e in B if is_log_row(e) or is_split_row(e)] + [e['path'] for e in A if is_log_row(e) or is_split_row(e)]
sdiffs = []
for p, eb in Bp.items():
    if in_subtree(p, skip_roots):
        continue
    ea = Ap.get(p)
    if ea is None:
        sdiffs.append((p, 'missing-after', None))
        continue
    nb = {k: v for k, v in eb.items() if k != 'path'}
    na = {k: v for k, v in ea.items() if k != 'path'}
    if nb != na:
        changed = {k: (nb.get(k), na.get(k)) for k in set(nb) | set(na) if nb.get(k) != na.get(k)}
        sdiffs.append((p, 'changed', changed))
added = []
for p, ea in Ap.items():
    if in_subtree(p, skip_roots):
        continue
    if p not in Bp:
        added.append((p, {k: v for k, v in ea.items() if k != 'path'}))
print(f'structural: base_els={len(B)} after_els={len(A)} missing_or_changed={len(sdiffs)} added={len(added)}')
for d in sdiffs[:6]:
    print('  DIFF', str(d)[:700])
for a in added[:6]:
    print('  ADDED', str(a)[:500])
