"""Copies the archive's daily Parquet and reference files into data/, so models read them locally.

Run: uv run python fetch.py [FIRST_DAY] [LAST_DAY]   (defaults: 2026-12-09 through yesterday, Colombo)
"""

import datetime
import os
import sys
import urllib.error
import urllib.request

ROOT = "https://data.metro.manasa.ai"
HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "data")
COLOMBO = datetime.timezone(datetime.timedelta(hours=5, minutes=30))


def download(url, target):
    if os.path.exists(target):
        return True
    os.makedirs(os.path.dirname(target), exist_ok=True)
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "metro-ml-fetch"})
        with urllib.request.urlopen(request, timeout=120) as response, open(target + ".part", "wb") as out:
            out.write(response.read())
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return False
        raise
    os.replace(target + ".part", target)
    return True


def main():
    yesterday = datetime.datetime.now(COLOMBO).date() - datetime.timedelta(days=1)
    first = datetime.date.fromisoformat(sys.argv[1] if len(sys.argv) > 1 else "2026-12-09")
    last = datetime.date.fromisoformat(sys.argv[2]) if len(sys.argv) > 2 else yesterday
    day = first
    while day <= last:
        # The edge keeps 404s, so files are asked for under the version the catalog uses.
        found = download(f"{ROOT}/fixes/date={day}/fixes.parquet?v=1", os.path.join(DATA, "fixes", f"{day}.parquet"))
        print(day, "ok" if found else "missing", flush=True)
        day += datetime.timedelta(days=1)
    for name in ("stops", "routes"):
        download(f"{ROOT}/reference/{name}.parquet", os.path.join(DATA, "reference", f"{name}.parquet"))
    download(f"{ROOT}/reference/manifest.json", os.path.join(DATA, "reference", "manifest.json"))


if __name__ == "__main__":
    main()
