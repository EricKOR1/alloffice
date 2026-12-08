# -*- coding: utf-8 -*-
"""자동 쪽 채움과 꼬리 줄 정리.

문서를 만드는 스크립트를 되풀이해 돌리면서, 쪽마다 줄 간격 배율(ls)과 글자 크기 배율(fs)을 조금씩 바꿔 쪽을 채우고,
한두 글자만 넘어간 꼬리 줄이 생긴 문단의 자간을 좁힌다. 렌더러(tools/render.py, rhwp)가 있어야 한다.

    python3 tools/autofit.py build.py out/plan.hwpx [--iters 12] [--bottom 2.6,1.2,0.6] [--tails] [--no-fit]

조건
- build.py는 `python3 build.py <출력 경로>`로 문서를 만들고, gosu.Book을 쓰며, 쪽마다 b.page(n)을 부른다(쪽 구성을 미리 정한 문서).
- 상태는 <출력 경로>.fit.json(쪽별 배율)과 <출력 경로>.tight.json(문단별 자간)에 남는다. 다음에 만들 때도 이 값이 쓰이게 하려면
  GOSU_FIT, HWPX_TIGHT 환경 변수로 같은 파일을 가리키면 된다(이 도구가 만들 때는 알아서 넣는다).
- --bottom은 쪽 아래에 남길 여백(mm)이다: '가장 많이, 가장 적게, 넓힌 판에서 가장 적게'. 기본값이면 A4 본문 높이 257mm에서
  252~254mm까지 채운다. 넓힌 판은 모든 글자를 2% 넓혀 만든 것으로, 한글이 렌더러보다 줄을 조금 넓게 잡아도 쪽이 넘치지 않는지 본다.
- 한글 2022와 렌더러의 쪽 높이는 내용에 따라 3mm쯤까지 다르게 나온다. 기본값은 그만큼을 남긴 것이다. 쪽마다 한글에서 확인할 문서라면
  --bottom 3.4,1.3,0.3으로 더 채우고, 한글에서 넘친 쪽만 <출력>.fit.json의 ls를 0.01~0.02 낮춘다.
- 각주가 있는 쪽은 각주 구분선 위까지를 채울 높이로 본다. 차례(b.toc())가 있으면 차례 쪽은 건너뛴다.
- 표 캡션이 있는 쪽은 캡션 하나에 1.5mm씩 빼고 본다(렌더러가 한글보다 그만큼 높게 잡는다). 그래서 화면에 찍히는 쪽 높이는 렌더러가 그린 것보다 작을 수 있다.
- 끝난 뒤 반드시 한글에서 쪽수와 쪽 시작을 확인한다.
"""
import sys, os, re, glob, json, subprocess, zipfile, argparse
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import svgtext, pagetext

ap = argparse.ArgumentParser()
ap.add_argument('script'); ap.add_argument('out')
ap.add_argument('--iters', type=int, default=16)
ap.add_argument('--bottom', default='2.6,1.2,0.6', help='쪽 아래 남길 여백(mm): 가장 많이, 가장 적게, 넓힌 판에서 가장 적게')
ap.add_argument('--stress', type=float, default=1.02)
ap.add_argument('--tails', action='store_true', help='꼬리 줄 정리도 한다')
ap.add_argument('--no-fit', action='store_true', help='쪽 채움은 건너뛴다')
ap.add_argument('--ls', default='0.84,1.24', help='줄 간격 배율 범위')
ap.add_argument('--fs', default='0.94,1.04', help='글자 크기 배율 범위')
ap.add_argument('--flex-from', type=float, default=1.08, help='줄 간격 배율이 여기까지 오면, 남는 높이는 제목 위와 b.flex() 자리의 간격으로 채운다')
ap.add_argument('--flex-max', type=float, default=7.0, help='늘림 간격의 한계(mm, 무게 1당). 제목 위가 휑해 보이지 않게 작게 둔다: 남는 높이는 내용으로 채운다')
A = ap.parse_args()
OUT = os.path.abspath(A.out)
FIT, TIGHT = OUT + '.fit.json', OUT + '.tight.json'
os.makedirs(os.path.dirname(OUT), exist_ok=True)
LS_MIN, LS_MAX = [float(x) for x in A.ls.split(',')]
FS_MIN, FS_MAX = [float(x) for x in A.fs.split(',')]


def load(p, default):
    return json.load(open(p, encoding='utf8')) if os.path.exists(p) else default


def build(stress=1.0, tag=''):
    out = OUT if not tag else OUT[:-5] + f'_{tag}.hwpx'
    env = dict(os.environ, GOSU_FIT=FIT, HWPX_TIGHT=TIGHT, GOSU_RSTRESS=str(stress))
    r = subprocess.run([sys.executable, os.path.abspath(A.script), out], capture_output=True, text=True, env=env)
    if not os.path.exists(out) or r.returncode:
        sys.exit('문서를 만들지 못했습니다:\n' + r.stdout[-400:] + r.stderr[-1200:])
    d = out + '.render'
    subprocess.run(f'rm -rf "{d}"', shell=True)
    r = subprocess.run([sys.executable, os.path.join(HERE, 'render.py'), out, d], capture_output=True, text=True)
    if not glob.glob(os.path.join(d, 'r*.svg')):
        sys.exit('렌더러가 쪽 그림을 만들지 못했습니다. refs/external-tools.md의 렌더러 준비를 확인하세요.\n' + r.stdout[-300:] + r.stderr[-600:])
    return out, d


def pages(hwpx, d):
    return pagetext.page_infos(hwpx, d)


def toc_end(pg, info):
    """차례가 차지한 마지막 쪽(0부터). 차례가 없으면 -1."""
    if not info.get('toc'): return -1
    span = pagetext.toc_span([x['text'] for x in pg], info.get('heads', []))
    return span[1] if span else -1


def starts(pg, marks, begin=0):
    """쪽 표지(그 쪽 맨 위에 놓인 글)로 계획한 쪽이 실제로 몇째 쪽에서 시작하는지 찾는다."""
    st = {}
    for n in sorted(marks, key=int):
        for k, x in enumerate(pg):
            if k >= begin and marks[n] in x['top'] and k not in st.values():
                st[n] = k; break
    return st


def view(page, is_note):
    """쪽의 (내용 높이, 채울 수 있는 높이 또는 None)."""
    if is_note and page['note']: return page['note']
    return page['bottom'], None


def fit():
    M_LOW, M_HIGH, M_S = [float(x) for x in A.bottom.split(',')]
    st = load(FIT, {'ls': {}, 'fs': {}})
    st.pop('join', None)      # 렌더러 없이 이어 쓴 쪽(flowfit.py)은 풀고, 계획한 쪽 구성대로 잰다
    st.setdefault('fx', {})
    cap, low_of, good, fcap, fgood = {}, {}, {}, {}, {}
    for it in range(A.iters):
        json.dump(st, open(FIT, 'w', encoding='utf8'))
        on, dn = build(1.0); os_, ds = build(A.stress, 's')
        marks = load(on + '.marks.json', {})
        if not marks:
            sys.exit('쪽 표지가 없습니다. 만드는 스크립트에서 쪽마다 b.page(n)을 불러 주세요.')
        (pn, full), (ps, _) = pages(on, dn), pages(os_, ds)
        info = load(on + '.heads.json', {})
        notes = set(str(x) for x in info.get('footnote_pages', []))
        flexw = info.get('flex', {})
        sn, ss = starts(pn, marks, toc_end(pn, info) + 1), starts(ps, load(os_ + '.marks.json', marks), toc_end(ps, info) + 1)
        keys = sorted(marks, key=int); res, done = [], True
        for i, n in enumerate(keys):
            if n not in sn or n not in ss:
                res.append(f'{n}쪽 ?'); done = False
                st['ls'][n] = round(max(LS_MIN, st['ls'].get(n, 1.0) * 0.97), 4)      # 표지를 못 찾으면 앞쪽이 넘친 것일 수 있어 조금 줄인다
                continue
            nxt = keys[i + 1] if i + 1 < len(keys) else None
            over_n = (sn.get(nxt, len(pn)) - sn[n]) > 1
            over_s = (ss.get(nxt, len(ps)) - ss[n]) > 1
            (x, av), (xs, avs) = view(pn[sn[n]], n in notes), view(ps[ss[n]], n in notes)
            av, avs = av or full, avs or full
            bias = pagetext.CAPTION_BIAS * int(info.get('captions', {}).get(n, 0))      # 표 캡션은 렌더러가 한글보다 높게 잡는다: 그만큼 빼고 본다
            x, xs = round(x - bias, 1), round(xs - bias, 1)
            LOW, HIGH, SMAX = av - M_LOW, av - M_HIGH, avs - M_S
            TGT = (LOW + HIGH) / 2 + 0.3
            low_of[n] = (x, LOW)
            cl, cf = st['ls'].get(n, 1.0), st['fs'].get(n, 1.0)
            fxn, wt = float(st['fx'].get(n, 0.0)), float(flexw.get(n, 0.0))
            if (over_n or over_s or x > HIGH or xs > SMAX) and fxn > 0.05:      # 늘림 간격을 준 쪽이 넘치면 그 간격부터 줄인다
                fcap[n] = min(fcap.get(n, 99.0), fxn)      # 이 값에서는 넘친다
                lo_ = fgood.get(n, 0.0)
                st['fx'][n] = round((lo_ + fcap[n]) / 2, 2) if fcap[n] - lo_ > 0.3 else round(lo_, 2)
                done = False
                res.append(f'{n}쪽 {"넘침 " if (over_n or over_s) else ""}{x}/{xs} 늘림↓ {st["fx"][n]}')
            elif x < LOW and wt > 0 and cl >= A.flex_from - 1e-4 and fxn < A.flex_max - 0.01:      # 줄 간격은 그만 넓히고 남는 높이를 간격에 나눈다
                fgood[n] = max(fgood.get(n, 0.0), fxn)      # 이 값까지는 넘치지 않는다
                new = min(A.flex_max, fxn + (TGT - x) / wt * 0.94)
                if n in fcap:      # 넘쳤던 값과의 사이를 반으로 좁혀 간다. 더 좁힐 수 없으면 여기서 멈춘다
                    new = min(new, (fgood[n] + fcap[n]) / 2) if fcap[n] - fgood[n] > 0.3 else fxn
                if new > fxn + 0.05:
                    st['fx'][n] = round(new, 2); done = False
                    res.append(f'{n}쪽 {x}/{xs} 늘림 {st["fx"][n]}')
                else:
                    res.append(f'{n}쪽 {x}/{xs}')
            elif over_n or over_s or x > HIGH or xs > SMAX:
                cap[n] = min(cap.get(n, 9), cl)
                step = 0.965 if over_n else (0.98 if over_s else 0.99)
                if cl > LS_MIN + 1e-4:
                    if good.get(n, 0) and good[n] < cl - 0.002:      # 넘치지 않던 값과 넘친 값 사이를 반으로 좁힌다
                        st['ls'][n] = round((good[n] + cl) / 2, 4)
                    else:
                        st['ls'][n] = round(max(LS_MIN, cl * step), 4)
                    done = False
                elif cf > FS_MIN + 1e-4:
                    st['fs'][n] = round(max(FS_MIN, cf * 0.985), 4); done = False
                res.append(f'{n}쪽 {"넘침 " if (over_n or over_s) else ""}{x}/{xs}')
            elif x < LOW:
                good[n] = max(good.get(n, 0), cl)
                if n in cap:      # 한 번 넘쳤던 쪽: 넘친 값과의 사이를 반으로 좁혀 올린다
                    new = round((cl + cap[n]) / 2, 4) if cap[n] - cl > 0.004 else cl
                else:
                    need = (TGT - x) / max(x, 1)
                    lim = min(LS_MAX, A.flex_from) if wt > 0 else LS_MAX      # 늘림 자리가 있는 쪽은 줄 간격을 flex-from까지만 넓힌다
                    new = round(min(lim, cl * (1 + min(max(need * 0.7, 0.004), 0.05))), 4)
                if new > cl + 0.0004:
                    st['ls'][n] = new; done = False
                res.append(f'{n}쪽 {x}/{xs}')
            else:
                good[n] = max(good.get(n, 0), cl)
                res.append(f'{n}쪽 {x}/{xs}')
        print(f'[{it}] 쪽수 {len(pn)}(넓힌 판 {len(ps)}), 본문 높이 {full}mm | ' + ', '.join(res))
        if done:
            break
    for n in sorted(st['ls'], key=int):      # 배율 한계까지 가고도 모자라거나 넘치는 쪽을 알린다
        if n in low_of and st['ls'][n] >= LS_MAX - 1e-4 and low_of[n][0] < low_of[n][1] - 0.05:
            print(f'  {n}쪽: 줄 간격을 한계({LS_MAX})까지 넓혀도 {low_of[n][0]}mm입니다(채울 높이 {low_of[n][1]}mm부터). 내용을 더하거나 표 높이·간격으로 채워야 합니다.')
        if n in sn and st['ls'][n] <= LS_MIN + 1e-4 and st['fs'].get(n, 1.0) <= FS_MIN + 1e-4:
            print(f'  {n}쪽: 배율을 한계까지 줄였습니다. 내용을 줄이거나 쪽 구성을 바꿔야 합니다.')
    json.dump(st, open(FIT, 'w', encoding='utf8'))
    return st


def tail_paras(hwpx):
    from lxml import etree
    HP = '{http://www.hancom.co.kr/hwpml/2011/paragraph}'
    root = etree.fromstring(zipfile.ZipFile(hwpx).read('Contents/section0.xml'))
    ps = []
    for p in root.iter(HP + 'p'):
        t = ''
        for run in p.findall(HP + 'run'):
            for tt in run.findall(HP + 't'):
                t += ''.join(tt.itertext())
                if tt.find(HP + 'lineBreak') is not None: t += '\x01'      # 구절 줄 나눔을 넣은 문단은 자간으로 풀지 않는다
        n = re.sub(r'\s', '', t)
        if len(n) >= 6: ps.append((p.get('id'), n))
    return ps


def find_tails(hwpx, d, maxc=4):
    ps = tail_paras(hwpx); pm = load(hwpx + '.pidmap.json', {})
    found = {}
    for f in sorted(glob.glob(os.path.join(d, 'r*.svg'))):
        L = svgtext.lines(open(f, encoding='utf8').read())
        for i in range(1, len(L)):
            a, b = L[i - 1], L[i]
            bt, at = re.sub(r'\s', '', b['t']), re.sub(r'\s', '', a['t'])
            core = re.sub(r'[^0-9A-Za-z가-힣]', '', bt)
            if not (0 < b['y'] - a['y'] <= 2.1 * max(a['fs'], b['fs'])): continue
            wa, wb = a['x1'] - a['x0'] + a['fs'], b['x1'] - b['x0'] + b['fs']
            short = (len(core) <= maxc and 1 <= len(bt) <= maxc + 2) or (1 <= len(core) <= 7 and wb <= 0.13 * wa)
            # 수와 단위가 두 줄로 갈린 곳('주거비는 1' / '년 정착을'): 글자 단위 줄 나눔에서 생긴다. 꼬리 줄처럼 자간으로 푼다
            split = bool(re.search(r'\d$', at)) and bool(re.match(r'(년|월|일|명|곳|개|원|%|시간|주|호|회|쪽|점|세|권|건|만|천|억|학급|차시|배)', bt))
            if not ((short and len(at) >= 7) or split): continue
            key = at[-9:] + bt
            key2 = at[-8:] + bt[:6]
            for pid, n in ps:      # 한 문단의 끝과 맞는 것만 꼬리 줄이다(표에서 위아래 칸이 이어져 보이는 것은 거른다)
                if '\x01' in n: continue
                if (short and len(at) >= 7 and n.endswith(key)) or (split and key2 in n):
                    k = pm.get(pid)
                    if k: found[k] = (at[-10:] + ' / ' + bt[:12], os.path.basename(f)[1:3])
    return found


def fix_tails():
    t = load(TIGHT, {})
    STEP = {0: -3, -3: -5, -5: -7, -7: -9}
    stuck = []
    for it in range(4):
        json.dump(t, open(TIGHT, 'w', encoding='utf8'))
        allf = {}
        for r, tag in ((1.0, ''), (1.025, 't1'), (1.05, 't2')):
            hw, d = build(r, tag)
            for k, v in find_tails(hw, d).items(): allf.setdefault(k, (v[0], v[1], r))
        n, stuck = 0, []
        for k, (txt, pg, r) in allf.items():
            nxt = None if k.startswith('?') else STEP.get(t.get(k, 0))
            if nxt is None:
                if not k.startswith('?'): t[k] = 0.01
                stuck.append((pg, txt, r))
            else:
                t[k] = nxt; n += 1
        print(f'[꼬리 줄 {it}] 찾음 {len(allf)}, 자간 좁힘 {n}, 남음 {len(stuck)}')
        if n == 0: break
    json.dump(t, open(TIGHT, 'w', encoding='utf8'))
    return stuck


if __name__ == '__main__':
    if not A.no_fit: fit()
    stuck = fix_tails() if A.tails else []
    if A.tails and not A.no_fit: fit()      # 자간을 바꾸면 줄 수가 달라질 수 있어 한 번 더 맞춘다
    build(1.0)
    for pg, txt, r in sorted(stuck):
        print(f'  자간으로 풀리지 않은 꼬리 줄: {pg}쪽 …{txt} (글자 너비 x{r}) → 구절 줄 나눔, 칸 너비, 문장 길이로 고친다')
    print('끝. 상태:', FIT, TIGHT, '| 한글에서 쪽수와 쪽 시작을 확인하세요.')
