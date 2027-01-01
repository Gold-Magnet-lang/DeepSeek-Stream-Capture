import json, re, sys, argparse

FALLBACK = re.compile(r'"v"\s*:\s*"((?:[^"\\]|\\.)*)"')

def extract(o, key):
    """从任意 JSON 结构里按出现的先后顺序取出文本"""
    if isinstance(o, str):
        return [o]
    if isinstance(o, dict):
        if key in o:
            return extract(o[key], key)
        for k in ('v', 'content', 'text', 'delta', 'message'):
            if k in o:
                return extract(o[k], key)
        return [s for v in o.values() for s in extract(v, key)]
    if isinstance(o, list):
        return [s for i in o for s in extract(i, key)]
    return []

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('src')
    ap.add_argument('dst', nargs='?', default='answer.txt')
    ap.add_argument('--key', default='v', help='要抽取的字段名，默认 v')
    ap.add_argument('--dedup', action='store_true', help='合并连续完全相同的片段')
    a = ap.parse_args()

    pieces = []
    for raw in open(a.src, encoding='utf-8-sig'):
        line = raw.strip()
        if not line:
            continue
        if line.startswith('data:'):
            line = line[5:].strip()
        if line in ('[DONE]', 'DONE'):
            break
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            m = FALLBACK.search(line)          # 半截坏行也抢救一下
            if m:
                try: pieces.append(json.loads('"' + m.group(1) + '"'))
                except Exception: pieces.append(m.group(1))
            continue
        pieces.extend(extract(obj, a.key))

    if a.dedup:
        ded = []
        for p in pieces:
            if not (ded and p == ded[-1]):
                ded.append(p)
        pieces = ded

    out = ''.join(pieces)
    with open(a.dst, 'w', encoding='utf-8', newline='') as f:
        f.write(out)
    print('片段=%d  字符=%d  -> %s' % (len(pieces), len(out), a.dst))

main()