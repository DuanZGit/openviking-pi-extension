#!/usr/bin/env bash
# Check OpenViking pi-* sessions for duplicate captured messages via REST API
# Usage: ov-dupcheck.sh [--all]  (default: newest 1 active pi-* session; --all: newest 5)
python3 - "$@" <<'EOF'
import collections, hashlib, json, os, sys, urllib.error, urllib.parse, urllib.request

conf_path = os.environ.get("OPENVIKING_CLI_CONFIG_FILE") or os.path.expanduser("~/.openviking/ovcli.conf")
cfg = json.load(open(conf_path, encoding="utf-8"))
base = cfg.get("url", "http://127.0.0.1:1933").rstrip("/")
key = cfg.get("api_key", "")
all_flag = "--all" in sys.argv

def ov_get(path):
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    req = urllib.request.Request(base + path, headers=headers)
    with urllib.request.urlopen(req, timeout=15) as r:
        return json.loads(r.read().decode("utf-8"))

sessions = [s for s in (ov_get("/api/v1/sessions").get("result") or []) if str(s.get("session_id", "")).startswith("pi-")]
sessions.sort(key=lambda s: str(s.get("mod_time", "")), reverse=True)
targets = sessions[:5] if all_flag else sessions[:1]

if not targets:
    print("No pi-* sessions found on OpenViking server.")
    sys.exit(0)

for s in targets:
    sid = s["session_id"]
    uri = f"viking://~/sessions/{sid}/messages.jsonl"
    try:
        res = ov_get("/api/v1/content/read?uri=" + urllib.parse.quote(uri, safe=":/"))
        raw = str(res.get("result") or "")
    except urllib.error.HTTPError as e:
        if e.code == 404:
            print(f"{sid[:42]:44s} msgs=  0 distinct=  0 重复副本=  0  OK 无未提交消息")
            continue
        print(f"{sid[:42]:44s} HTTP {e.code}")
        continue
    ms = [json.loads(l) for l in raw.splitlines() if l.strip()]
    c = collections.Counter()
    for m in ms:
        b = json.dumps(m.get("content") or m.get("parts"), ensure_ascii=False, sort_keys=True)
        c[(m.get("role"), hashlib.md5(b.encode()).hexdigest())] += 1
    extra = sum(v - 1 for v in c.values() if v > 1)
    verdict = "OK 无重复" if extra == 0 else "仍在重复（检查扩展是否多处加载）"
    print(f"{sid[:42]:44s} msgs={len(ms):3d} distinct={len(c):3d} 重复副本={extra:3d}  {verdict}")
EOF
