"""Compare TZif offsets to ICU 78.3's explicit zoneinfo64 transition records.

Usage: python3 scripts/verify-icu-history.py /path/to/zoneinfo64.txt
The named input is an optional independent audit fixture, not a build input.
"""
import hashlib
import io
import re
import sys
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

source = Path(sys.argv[1]).read_bytes()
if hashlib.sha256(source).hexdigest() != '726b7eecf58a39bc0c9b61ba1b140bbac0f1d3d08d0d89d9d0f26ca27ad0a6a8':
    sys.exit('expected release-78.3 ICU zoneinfo64.txt (TZVersion 2026a)')
zones = source.decode().split('Zones:array {', 1)[1].split(' Names {', 1)[0]
index = {name: int(i) for name, i in re.findall(r'/\* (.*?) \*/ :int \{ (\d+) \}', zones)}
tables = {}


def ints(body, key):
    match = re.search(key + r':intvector\s*\{([^}]*)\}', body)
    return [int(x) for x in re.findall(r'-?\d+', match[1])] if match else []


def int64s(words):
    return [(high << 32) | (low & 0xffffffff) for high, low in zip(words[::2], words[1::2])]


for name, body, i in re.findall(r'/\* ([^ *]+) \*/ :table \{(.*?)\} //Z#(\d+)', zones, re.S):
    index[name] = int(i)
    times = int64s(ints(body, 'transPre32')) + ints(body, 'trans') + int64s(ints(body, 'transPost32'))
    match = re.search(r'typeMap:bin\s*\{\s*"([a-fA-F0-9]+)"\s*\}', body)
    types = bytes.fromhex(match[1]) if match else b''
    assert len(times) == len(types), name
    offsets = ints(body, 'typeOffsets')  # raw and seasonal seconds per type
    tables[int(i)] = (times, types, [raw + dst for raw, dst in zip(offsets[::2], offsets[1::2])])

archive = Path(__file__).resolve().parents[1] / 'internal/workerconfig/intl-zones.zip'
checks = 0
with zipfile.ZipFile(archive) as rules:
    for name in rules.namelist():
        location = ZoneInfo.from_file(io.BytesIO(rules.read(name)), key=name)
        times, types, offsets = tables[index[name]]
        previous = offsets[0]
        for epoch, kind in zip(times, types):
            current = offsets[kind]
            for instant, expected in [(epoch - 1, previous), (epoch, current)]:
                civil = datetime.fromtimestamp(instant, timezone.utc).astimezone(location)
                if civil.utcoffset().total_seconds() != expected:
                    sys.exit(f'{name} at {instant}: {civil.utcoffset()} vs {expected} seconds')
                checks += 1
            previous = current
    print(f'{len(rules.namelist())} rule files, {checks} explicit ICU boundary offsets agree')
