#!/bin/sh
# How often PsyBrain links were shown and clicked, from all Caddy access logs, including rotations.
# Live: sh deploy/psybrain.sh [--since YYYY-MM-DD] [--until YYYY-MM-DD]
# Offline, the same Python stage: sh deploy/psybrain.sh --stdin [date options] < sample.jsonl
# Arrivals on their side are PsyBrain's to count (every link carries utm_source=psyhot).
set -e
cd "$(dirname "$0")/.."

analyze() {
  python3 -c '
import argparse, json, re, sys
from collections import Counter
from datetime import date, datetime
from urllib.parse import parse_qs, urlsplit
from zoneinfo import ZoneInfo

def calendar_date(value):
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise ValueError("expected YYYY-MM-DD")
    return date.fromisoformat(value)

parser = argparse.ArgumentParser(description="PsyBrain links shown and clicked (Beijing dates, inclusive)")
parser.add_argument("--since", type=calendar_date)
parser.add_argument("--until", type=calendar_date)
args = parser.parse_args()
if args.since and args.until and args.since > args.until:
    parser.error("--until must be on or after --since")

beijing = ZoneInfo("Asia/Shanghai")
places = {"topic": "列表蓝分", "item": "详情页蓝分", "header": "主题页入口"}
days, spots, papers = Counter(), Counter(), Counter()

for line in sys.stdin:
    try:
        entry = json.loads(line)
        if isinstance(entry, dict) and entry.get("_log_read_failed") is True:
            sys.exit("Could not read Caddy access logs")
        request = entry["request"]
        url = urlsplit(request["uri"])
        if url.path != "/_ev":
            continue
        query = parse_qs(url.query, max_num_fields=32)
        action, place = query.get("a", [""])[0], query.get("w", [""])[0]
        if query.get("k", [""])[0] != "psybrain" or action not in ("view", "click") or place not in places:
            continue
        agents = [v for k, v in (request.get("headers") or {}).items() if k.lower() == "user-agent"]
        if re.search(r"bot|spider|crawl", str(agents), re.I):
            continue
        day = datetime.fromtimestamp(float(entry["ts"]), beijing).date()
        if (args.since and day < args.since) or (args.until and day > args.until):
            continue
        paper = query.get("id", [""])[0]
        days[(day, action)] += 1
        spots[(place, action)] += 1
        if re.fullmatch(r"[A-Za-z0-9_-]{1,64}", paper):
            papers[(paper, action)] += 1
    except (ValueError, TypeError, KeyError, AttributeError, OverflowError, OSError):
        continue

def row(label, counts, key):
    shown, clicked = counts[(key, "view")], counts[(key, "click")]
    rate = f"{100 * clicked / shown:.1f}%" if shown else "0.0%"
    print("\t".join([label, str(shown), str(clicked), rate]))

print("日期\t展示\t点击\t点击率")
for day in sorted({key for key, action in days}):
    row(str(day), days, day)
print("\n位置\t展示\t点击\t点击率")
for place, label in places.items():
    row(label, spots, place)
print("\n论文（点击最多的 20 篇）\t展示\t点击\t点击率")
clicked = sorted((key for key, action in papers if action == "click"), key=lambda key: (-papers[(key, "click")], key))
for paper in clicked[:20]:
    row(f"/items/{paper}", papers, paper)
' "$@"
}

if [ "${1:-}" = "--stdin" ]; then
  shift
  analyze "$@"
else
  {
    docker compose --profile https exec -T caddy sh -c '
      set -e
      for f in /data/logs/access*; do
        [ -e "$f" ] || continue
        case "$f" in *.gz) gunzip -c "$f" ;; *) cat "$f" ;; esac
      done' || printf '%s\n' '{"_log_read_failed":true}'
  } | analyze "$@"
fi
