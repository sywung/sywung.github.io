#!/usr/bin/env python3
"""數譜（Solfano）曲譜檔工具 / Solfano score file tool. 只需要 Python 3.9+，不必安裝套件。

  python3 solfano.py unpack 歌.solfanoz 歌.json     解開成可編輯的 JSON（也可以給 .solfano 資料夾）
  python3 solfano.py check  歌.json                 檢查（.json、.solfanoz、.solfano 都可以）
  python3 solfano.py pack   歌.json 歌.solfanoz     檢查後打包，用數譜開啟

格式說明 / Format: https://twater.cc/solfano/format.txt
"""
import json
import re
import sys
import uuid
import zlib
from datetime import datetime, timezone
from fractions import Fraction
from pathlib import Path

MAGIC = b"SOLFANOZ\x01\x00"
MAX_BYTES = 50 * 1024 * 1024
SCHEMA = 7
KEYS = ["Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#"]
BASES = (1, 2, 4, 8, 16, 32, 64)
STEPS = (0, 2, 4, 5, 7, 9, 11)
BARLINES = ("normal", "double", "repeatStart", "repeatEnd", "final")
DYNAMICS = ("pp", "p", "mp", "mf", "f", "ff", "cresc", "dim", "end")
JUMPS = ("segno", "coda", "toCoda", "fine", "dc", "dcAlFine", "dcAlCoda", "ds", "dsAlFine", "dsAlCoda")
ORNAMENTS = ("tr", "trLong", "mordentUp", "mordentDown", "mordentUpLong", "mordentDownLong", "turn", "turnInverted")
QUALITY = re.compile(r"(?:maj|min|dim|aug|sus|add|omit|alt|no|/9|[mMo°øΔ+\-#b()0-9])*")


class Bad(Exception):
    """檔案的內容不符合格式。"""


# ---- 讀寫 ----

def load(path):
    path = Path(path)
    if path.is_dir():
        box = {"format": "solfano-shared-score", "formatVersion": 1}
        for part in ("manifest", "score", "layout", "settings"):
            file = path / f"{part}.json"
            if file.exists():
                box[part] = json.loads(file.read_text("utf-8"))
        return box
    data = path.read_bytes()
    if data.startswith(MAGIC):
        inflate = zlib.decompressobj(-15)  # raw DEFLATE，沒有 zlib 檔頭
        data = inflate.decompress(data[len(MAGIC):], MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise Bad("解開後超過 50 MB")
    return json.loads(data.decode("utf-8"))


def encode(box):
    text = json.dumps(box, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    deflate = zlib.compressobj(9, zlib.DEFLATED, -15)
    return MAGIC + deflate.compress(text.encode("utf-8")) + deflate.flush()


# ---- 補上可省略的欄位 ----

def new_id():
    return str(uuid.uuid4()).upper()


def complete(box):
    """回傳補齊的新內容：缺少的 id、預設值，以及依曲譜重算的 manifest。"""
    score = box.get("score") or {}
    measures = [complete_measure(m, i) for i, m in enumerate(score.get("measures", []))]
    meta = {**dict.fromkeys(("title", "subtitle", "lyricist", "composer", "copyright"), ""), "notes": [], **score.get("metadata", {})}
    tracks = [{"id": new_id(), "kind": "verse", "verseNumber": i + 1, "syllables": {}, **t} for i, t in enumerate(score.get("lyricTracks", []))]
    score = {**score, "metadata": meta, "measures": measures, "lyricTracks": tracks, "slurs": score.get("slurs", [])}
    return {**box, "format": "solfano-shared-score", "formatVersion": 1, "score": score,
            "layout": box.get("layout", {}), "manifest": manifest(box.get("manifest", {}), score)}


def complete_measure(measure, index):
    voices = [{**v, "events": [complete_event(e) for e in v.get("events", [])]} for v in measure.get("voices", [])]
    return {"id": new_id(), "number": str(index + 1), "barline": "normal", **measure, "voices": voices}


def complete_event(event):
    notes = [{"id": new_id(), "isTiedFromPrevious": False, **n, "pitch": complete_pitch(n["pitch"])} for n in event.get("notes", [])]
    graces = [{**g, "pitch": complete_pitch(g["pitch"]), "value": {"dots": 0, **g["value"]}} for g in event.get("graceNotes", [])]
    return {"id": new_id(), "fingering": [], "hasArpeggio": False, **event,
            "value": {"dots": 0, **event["value"]}, "notes": notes, "graceNotes": graces}


def complete_pitch(pitch):
    return {"octave": 0, "alteration": 0, **pitch}


def manifest(old, score):
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    first = score["measures"][0] if score["measures"] else None
    meta = score["metadata"]
    private = ("sourceFilename", "sourceFileSHA256", "parserVersion")
    kept = {k: v for k, v in old.items() if k not in private}
    return {"documentID": new_id(), "createdAt": now, **kept, "updatedAt": now,
            "title": meta["title"] or old.get("title") or "未命名曲譜", "subtitle": meta["subtitle"], "composer": meta["composer"],
            "key": KEYS[first["key"]["fifths"] + 7] if first else "",
            "timeSignature": "{beats}/{beatUnit}".format(**first["timeSignature"]) if first else "",
            "measureCount": len(score["measures"]), "schemaVersion": SCHEMA, "minReaderVersion": reader_version(score)}


def reader_version(score):
    """讀這份曲譜最少要第幾版格式；較舊的 App 會請使用者更新，而不是默默漏掉內容。"""
    measures = score["measures"]
    events = [e for m in measures for v in m["voices"] for e in v["events"]]
    if score.get("ottavas") or any(e.get("ornament") for e in events):
        return 7
    if any(m.get("jumps") for m in measures):
        return 6
    if any(m.get("dynamics") or m.get("pedals") for m in measures) or any(e.get("articulations") for e in events):
        return 5
    if any(m.get("chords") for m in measures):
        return 4
    if any(m.get("ending") is not None for m in measures):
        return 3
    return 2 if any(e["value"].get("triplet") for e in events) else 1


# ---- 檢查 ----

def length(value):
    if value["base"] not in BASES or value["dots"] not in range(4):
        raise Bad(f"時值不對：{value}")
    if value.get("triplet"):
        if value["dots"]:
            raise Bad("三連音不能有附點")
        return Fraction(2, 3 * value["base"])
    return Fraction(2 ** (value["dots"] + 1) - 1, value["base"] * 2 ** value["dots"])


def midi(pitch, fifths):
    if pitch["degree"] not in range(1, 8) or pitch["octave"] not in range(-5, 6) or pitch["alteration"] not in range(-2, 3):
        raise Bad(f"音高不對：{pitch}")
    up = fifths * 7 % 12
    return 60 + pitch["octave"] * 12 + STEPS[pitch["degree"] - 1] + pitch["alteration"] + (up - 12 if up > 6 else up)


def check(score):
    """回傳 (錯誤, 提醒)。有錯誤時數譜打不開；提醒是打得開但拍數或連結可能不對。"""
    errors, warnings = [], []
    if not score["measures"]:
        errors.append("沒有小節")
    ids = [x["id"] for m in score["measures"] for x in walk_ids(m)]
    if len(ids) != len(set(ids)):
        errors.append("小節、項目或音符的 id 重複")
    shifts = ottava_shifts(score)
    previous, pickup, total = {}, None, len(score["measures"])
    for index, measure in enumerate(score["measures"]):
        try:
            found, longest = check_measure(measure, previous, shifts)
        except Bad as problem:
            errors.append(f"第 {index + 1} 小節：{problem}")
            continue
        full = Fraction(measure["timeSignature"]["beats"], measure["timeSignature"]["beatUnit"])
        if index == 0 and longest < full:
            pickup = longest
        for name, actual in found["lengths"]:
            closes = index == total - 1 and pickup is not None and pickup + actual == full
            if actual > full or (0 < actual < full and index > 0 and not closes):
                warnings.append(f"第 {index + 1} 小節 {name}：時值總和是 {actual}，應為 {full}")
        warnings += [f"第 {index + 1} 小節 {text}" for text in found["warnings"]]
    events = {e["id"] for m in score["measures"] for v in m["voices"] for e in v["events"]}
    for track in score["lyricTracks"]:
        if track["kind"] not in ("verse", "translation", "romanization"):
            errors.append(f"歌詞的 kind 不對：{track['kind']}")
        lost = len(set(track["syllables"]) - events)
        if lost:
            warnings.append(f"第 {track['verseNumber']} 段歌詞有 {lost} 個字對不到音符")
    if any(s["from"] not in events or s["to"] not in events for s in score["slurs"]):
        warnings.append("有圓滑線對不到音符")
    for mark in score.get("ottavas") or []:
        if mark["kind"] not in ("8va", "8vb"):
            errors.append(f"ottavas 的 kind 只能是 8va 或 8vb：{mark['kind']}")
        elif mark["from"] not in shifts or mark["to"] not in shifts:
            warnings.append("有 8va／8vb 對不到音符，或起訖不在同一聲部、順序相反")
    return errors, warnings


def ottava_shifts(score):
    """8va、8vb 蓋到的項目 id 與移動的半音數。"""
    order = {}
    for voice in (v for m in score["measures"] for v in m["voices"]):
        order.setdefault((voice["key"]["hand"], voice["key"]["number"]), []).extend(e["id"] for e in voice["events"])
    shifts = {}
    for mark in score.get("ottavas") or []:
        for events in order.values():
            if mark["from"] in events and mark["to"] in events:
                covered = events[events.index(mark["from"]):events.index(mark["to"]) + 1]
                shifts.update(dict.fromkeys(covered, 12 if mark["kind"] == "8va" else -12))
    return shifts


def is_ornament(mark):
    if mark is None:
        return True
    alteration = mark.get("alteration", 0)
    return mark.get("kind") in ORNAMENTS and alteration in (-1, 0, 1) and not (alteration and mark["kind"].startswith("turn"))


def walk_ids(measure):
    yield measure
    for voice in measure["voices"]:
        for event in voice["events"]:
            yield event
            yield from event["notes"]


def is_finger_places(places):
    def number(value, kinds):
        return isinstance(value, kinds) and not isinstance(value, bool)
    return places is None or isinstance(places, list) and all(
        p is None or isinstance(p, dict) and number(p.get("note"), int) and p["note"] >= 0
        and number(p.get("x"), (int, float)) and number(p.get("y"), (int, float)) for p in places)


def check_measure(measure, previous, shifts):
    time, fifths = measure["timeSignature"], measure["key"]["fifths"]
    if time["beats"] not in range(1, 65) or time["beatUnit"] not in BASES:
        raise Bad(f"拍號不對：{time}")
    if fifths not in range(-7, 8):
        raise Bad(f"調號不對：{fifths}")
    if measure["barline"] not in BARLINES:
        raise Bad(f"小節線不對：{measure['barline']}")
    tempo = measure.get("tempo")
    if tempo and (tempo["bpm"] not in range(1, 1001) or tempo["beatUnit"] not in BASES):
        raise Bad(f"速度不對：{tempo}")
    check_marks(measure)
    lengths, warnings = [], []
    for voice in measure["voices"]:
        key = (voice["key"]["hand"], voice["key"]["number"])
        if key[0] not in ("right", "left"):
            raise Bad(f"hand 只能是 right 或 left：{key[0]}")
        name = {"right": "RH", "left": "LH"}[key[0]] + ("" if key[1] == 1 else str(key[1]))
        onset = Fraction(0)
        for event in voice["events"]:
            onset += length(event["value"])
            for grace in event["graceNotes"]:
                midi(grace["pitch"], fifths), length(grace["value"])
            if set(event.get("articulations") or []) - {"staccato", "accent", "fermata"}:
                raise Bad(f"奏法不對：{event['articulations']}")
            if not is_finger_places(event.get("fingeringPositions")):
                raise Bad(f"指法的位置不對：{event['fingeringPositions']}")
            if not is_ornament(event.get("ornament")):
                raise Bad(f"裝飾音不對：{event['ornament']}")
            sounding = [midi(n["pitch"], fifths) for n in event["notes"]]
            if any(not 21 <= s + shifts.get(event["id"], 0) <= 108 for s in sounding):
                warnings.append(f"{name}：超出 88 鍵")
            if any(n["isTiedFromPrevious"] and s not in previous.get(key, ()) for n, s in zip(event["notes"], sounding)):
                warnings.append(f"{name}：延音線前面沒有相同的音")
            previous[key] = sounding
        if onset.denominator & (onset.denominator - 1):
            warnings.append(f"{name}：三連音沒有湊滿")
        lengths.append((name, onset))
    return {"lengths": lengths, "warnings": warnings}, max((v for _, v in lengths), default=Fraction(0))


def check_marks(measure):
    for name, allowed in (("dynamics", DYNAMICS), ("pedals", ("down", "up"))):
        if any(mark["value"] not in allowed for mark in measure.get(name) or []):
            raise Bad(f"{name} 只能用 {'、'.join(allowed)}")
    for name in ("dynamics", "pedals", "chords"):
        for mark in measure.get(name) or []:
            if mark["position"]["numerator"] < 0 or mark["position"]["denominator"] <= 0:
                raise Bad(f"{name} 的 position 不對：{mark['position']}")
    for chord in measure.get("chords") or []:
        symbol = chord["symbol"]
        if len(symbol["quality"]) > 16 or not QUALITY.fullmatch(symbol["quality"]):
            raise Bad(f"和弦看不懂：{symbol['quality']}")
        for tone in filter(None, (symbol["root"], symbol.get("bass"))):
            midi({"octave": 0, **tone}, 0)
    if set(measure.get("jumps") or []) - set(JUMPS):
        raise Bad(f"跳躍記號不對：{measure['jumps']}")
    if set(measure.get("ending") or []) - set(range(1, 10)):
        raise Bad(f"跳房子只能是 1～9：{measure['ending']}")


# ---- 指令 ----

def main(arguments):
    if len(arguments) not in (2, 3) or arguments[0] not in ("unpack", "check", "pack") or (arguments[0] == "check") != (len(arguments) == 2):
        print(__doc__)
        return 2
    command, source = arguments[:2]
    if len(arguments) == 3 and Path(arguments[2]).exists():
        print(f"{arguments[2]} 已經存在，請換一個檔名。")
        return 1
    try:
        box = load(source)
        if command == "unpack":
            Path(arguments[2]).write_text(json.dumps(box, ensure_ascii=False, indent=1, sort_keys=True) + "\n", "utf-8")
            print(f"已解開到 {arguments[2]}")
            return 0
        box = complete(box)
        errors, warnings = check(box["score"])
    except KeyError as problem:
        print(f"錯誤：少了必要的欄位 {problem}")
        return 1
    except (Bad, OSError, ValueError, TypeError, AttributeError, IndexError, zlib.error) as problem:
        print(f"錯誤：讀不懂這個檔案：{problem}")
        return 1
    for text in errors:
        print("錯誤：" + text)
    for text in warnings:
        print("提醒：" + text)
    if errors:
        return 1
    print(f"{box['manifest']['title']}：{len(box['score']['measures'])} 小節，{len(warnings)} 個提醒")
    if command == "pack":
        Path(arguments[2]).write_bytes(encode(box))
        print(f"已存成 {arguments[2]}，用數譜開啟即可")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
