// 數譜（Solfano）曲譜轉換：.solfanoz ⇄ 文字譜、JSON。只在瀏覽器裡執行，不連網路。
// 格式說明：https://twater.cc/solfano/format.txt 。規則要和 App 的 JianpuParser、JianpuFormatter 一致。

const MAGIC = new Uint8Array([...new TextEncoder().encode("SOLFANOZ"), 1, 0]);
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_TEXT = 500_000;
const MAX_MEASURES = 2_000;
const SCHEMA = 7;
const BASES = [1, 2, 4, 8, 16, 32, 64];
const STEPS = [0, 2, 4, 5, 7, 9, 11];
const KEYS = ["Cb", "Gb", "Db", "Ab", "Eb", "Bb", "F", "C", "G", "D", "A", "E", "B", "F#", "C#"];
const BARLINES = ["normal", "double", "repeatStart", "repeatEnd", "final"];
const LEVELS = ["pp", "p", "mp", "mf", "f", "ff"];
const DYNAMICS = [...LEVELS, "cresc", "dim", "end"];
const PEDALS = ["down", "up"];
const JUMPS = ["segno", "coda", "toCoda", "fine", "dc", "dcAlFine", "dcAlCoda", "ds", "dsAlFine", "dsAlCoda"];
const RETURNS = JUMPS.slice(4);
const LYRIC_KINDS = ["verse", "translation", "romanization"];
const ARTICULATIONS = [["staccato", "*"], ["accent", ">"], ["fermata", "^"]];
// 裝飾音；迴音上下兩個音都會彈到，不能加升降。
const ORNAMENTS = ["tr", "trLong", "mordentUp", "mordentDown", "mordentUpLong", "mordentDownLong", "turn", "turnInverted"];
const TURNS = ORNAMENTS.slice(6);
const OTTAVAS = ["8va", "8vb"];
const QUALITY = /^(?:maj|min|dim|aug|sus|add|omit|alt|no|\/9|[mMo°øΔ+\-#b()0-9])*$/u;

/** 內容不符合格式；訊息直接給使用者看。 */
export class ScoreFileError extends Error {}

let isEnglish = false;
export function useEnglish(value) { isEnglish = value; }
const say = (zh, en) => (isEnglish ? en : zh);
const fail = (zh, en) => { throw new ScoreFileError(say(zh, en)); };
const newID = () => crypto.randomUUID().toUpperCase();
const copyOf = (value) => structuredClone(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- 分數 ----

const gcd = (a, b) => (b ? gcd(b, a % b) : Math.abs(a) || 1);
const frac = (top, bottom = 1) => { const d = gcd(top, bottom); return [top / d, bottom / d]; };
const add = (a, b) => frac(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
const compare = (a, b) => a[0] * b[1] - b[0] * a[1];
const isDyadic = (a) => (a[1] & (a[1] - 1)) === 0;
const show = (a) => (a[1] === 1 ? `${a[0]}` : `${a[0]}/${a[1]}`);
const positionOf = (mark) => frac(mark.position.numerator, mark.position.denominator);
const asPosition = (a) => ({ numerator: a[0], denominator: a[1] });

function lengthOf(value) {
  if (value.triplet) return frac(2, 3 * value.base);
  const power = 2 ** (value.dots ?? 0);
  return frac(2 * power - 1, value.base * power);
}
const measureLength = (measure) => frac(measure.timeSignature.beats, measure.timeSignature.beatUnit);
const totalLength = (events) => events.reduce((sum, e) => add(sum, lengthOf(e.value)), [0, 1]);

function midi(pitch, fifths = 0) {
  const up = ((fifths * 7) % 12 + 12) % 12;
  return 60 + pitch.octave * 12 + STEPS[pitch.degree - 1] + pitch.alteration + (up > 6 ? up - 12 : up);
}

const voiceEvents = (measure, hand, number) => measure.voices.find((v) => v.key.hand === hand && v.key.number === number)?.events ?? [];
const label = (key) => (key.hand === "right" ? "RH" : "LH") + (key.number === 1 ? "" : key.number);
const compareKeys = (a, b) => (a.hand === b.hand ? a.number - b.number : a.hand === "right" ? -1 : 1);

// ---- 檔案 ----

/** 讀 .solfanoz 或 JSON 的內容；回傳補齊的整份資料。 */
export async function readFile(bytes) {
  if (bytes.length > MAX_BYTES) fail("檔案超過 50 MB。", "The file is larger than 50 MB.");
  const isPacked = MAGIC.every((byte, i) => bytes[i] === byte);
  let box;
  try {
    const data = isPacked ? await inflate(bytes.subarray(MAGIC.length)) : bytes;
    box = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
  } catch (error) {
    if (error instanceof ScoreFileError) throw error;
    fail("這個檔案壞了，或不是數譜的曲譜檔。", "This file is damaged or is not a Solfano score.");
  }
  return complete(box);
}

export async function pack(box) {
  const done = complete(box);
  const { errors } = check(done.score);
  if (errors.length) fail(errors.join("\n"), errors.join("\n"));
  const text = new TextEncoder().encode(JSON.stringify(done));
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  const body = new Uint8Array(await new Response(stream).arrayBuffer());
  const file = new Uint8Array(MAGIC.length + body.length);
  file.set(MAGIC);
  file.set(body, MAGIC.length);
  return file;
}

/** 邊解壓縮邊檢查大小，刻意做成極小卻能解出極大內容的檔案不會佔滿記憶體。 */
async function inflate(bytes) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_BYTES) {
      await reader.cancel();
      fail("解開後超過 50 MB。", "The unpacked file is larger than 50 MB.");
    }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

// ---- 補上可省略的欄位 ----

export function complete(box) {
  try {
    if (!Array.isArray(box.score.measures) || !box.score.measures.length) fail("曲譜裡沒有小節。", "The score has no measures.");
    if ((box.manifest?.minReaderVersion ?? 1) > SCHEMA || (box.formatVersion ?? 1) > 1) {
      fail("這份曲譜用了較新的格式，這個網頁還不支援。", "This score uses a newer format that this page does not support yet.");
    }
    const score = box.score;
    const metadata = { title: "", subtitle: "", lyricist: "", composer: "", copyright: "", notes: [], ...score.metadata };
    const done = {
      ...score, metadata, measures: score.measures.map(completeMeasure), slurs: score.slurs ?? [],
      lyricTracks: (score.lyricTracks ?? []).map((t, i) => ({ id: newID(), kind: "verse", verseNumber: i + 1, syllables: {}, ...t })),
    };
    return { ...box, format: "solfano-shared-score", formatVersion: 1, layout: box.layout ?? {}, manifest: manifestOf(box.manifest ?? {}, done), score: done };
  } catch (error) {
    if (error instanceof ScoreFileError) throw error;
    return fail("曲譜少了必要的欄位，或欄位的格式不對。", "The score is missing required fields or has invalid ones.");
  }
}

const completePitch = (pitch) => ({ octave: 0, alteration: 0, ...pitch });
const completeValue = (value) => ({ dots: 0, ...value });

function completeMeasure(measure, index) {
  return {
    id: newID(), number: String(index + 1), barline: "normal", ...measure,
    voices: measure.voices.map((voice) => ({ ...voice, events: voice.events.map(completeEvent) })),
  };
}

function completeEvent(event) {
  return {
    id: newID(), fingering: [], hasArpeggio: false, ...event, value: completeValue(event.value),
    notes: (event.notes ?? []).map((n) => ({ id: newID(), isTiedFromPrevious: false, ...n, pitch: completePitch(n.pitch) })),
    graceNotes: (event.graceNotes ?? []).map((g) => ({ ...g, pitch: completePitch(g.pitch), value: completeValue(g.value) })),
  };
}

function manifestOf(old, score) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  const first = score.measures[0];
  const { sourceFilename, sourceFileSHA256, parserVersion, ...kept } = old; // 來源檔名只對原作者有用，不帶出去
  return {
    documentID: newID(), createdAt: now, ...kept, updatedAt: now,
    title: score.metadata.title || old.title || say("未命名曲譜", "Untitled Score"), subtitle: score.metadata.subtitle, composer: score.metadata.composer,
    key: KEYS[first.key.fifths + 7] ?? "", timeSignature: `${first.timeSignature.beats}/${first.timeSignature.beatUnit}`,
    measureCount: score.measures.length, schemaVersion: SCHEMA, minReaderVersion: readerVersion(score),
  };
}

/** 讀這份曲譜最少要第幾版格式；較舊的 App 會請使用者更新，而不是默默漏掉內容。 */
function readerVersion({ measures, ottavas }) {
  const events = measures.flatMap((m) => m.voices.flatMap((v) => v.events));
  if (ottavas?.length || events.some((e) => e.ornament)) return 7;
  if (measures.some((m) => m.jumps?.length)) return 6;
  if (measures.some((m) => m.dynamics?.length || m.pedals?.length) || events.some((e) => e.articulations?.length)) return 5;
  if (measures.some((m) => m.chords?.length)) return 4;
  if (measures.some((m) => m.ending)) return 3;
  return events.some((e) => e.value.triplet) ? 2 : 1;
}

// ---- 檢查 ----

/** errors：App 打不開。warnings：打得開，但拍數或連結可能不對。 */
export function check(score) {
  const errors = [], warnings = [], previous = {}, ids = [], shifts = ottavaShifts(score);
  let pickup = null;
  score.measures.forEach((measure, index) => {
    const at = say(`第 ${index + 1} 小節`, `Measure ${index + 1}`);
    ids.push(measure.id);
    const problem = badAttribute(measure);
    if (problem) { errors.push(`${at}：${problem}`); return; }
    const full = measureLength(measure);
    const lengths = [];
    for (const voice of measure.voices) {
      const name = label(voice.key);
      for (const event of voice.events) {
        ids.push(event.id, ...event.notes.map((n) => n.id));
        const bad = badEvent(event);
        if (bad) { errors.push(`${at} ${name}：${bad}`); return; }
        const sounding = event.notes.map((n) => midi(n.pitch, measure.key.fifths));
        if (sounding.some((s) => s + (shifts.get(event.id) ?? 0) < 21 || s + (shifts.get(event.id) ?? 0) > 108)) warnings.push(`${at} ${name}：${say("超出 88 鍵", "outside the 88 keys")}`);
        if (event.notes.some((n, i) => n.isTiedFromPrevious && !previous[name]?.includes(sounding[i]))) {
          warnings.push(`${at} ${name}：${say("延音線前面沒有相同的音", "a tie has no matching note before it")}`);
        }
        previous[name] = sounding;
      }
      const length = totalLength(voice.events);
      if (!isDyadic(length)) warnings.push(`${at} ${name}：${say("三連音沒有湊滿", "a triplet is incomplete")}`);
      lengths.push([name, length]);
    }
    const longest = lengths.reduce((best, [, l]) => (compare(l, best) > 0 ? l : best), [0, 1]);
    if (index === 0 && compare(longest, full) < 0) pickup = longest;
    for (const [name, length] of lengths) {
      const difference = compare(length, full);
      const closes = index === score.measures.length - 1 && pickup && compare(add(pickup, length), full) === 0;
      if (difference > 0 || (difference < 0 && length[0] > 0 && index > 0 && !closes)) {
        warnings.push(`${at} ${name}：${say(`時值總和是 ${show(length)}，應為 ${show(full)}`, `note lengths add up to ${show(length)}, expected ${show(full)}`)}`);
      }
    }
  });
  if (new Set(ids).size !== ids.length) errors.push(say("小節、項目或音符的 id 重複。", "Some ids are used more than once."));
  if (score.lyricTracks.some((t) => !LYRIC_KINDS.includes(t.kind))) errors.push(say("歌詞的 kind 不對。", "A lyric track has an invalid kind."));
  if (score.ottavas?.some((o) => !OTTAVAS.includes(o.kind) || typeof o.from !== "string" || typeof o.to !== "string")) errors.push(say("8va／8vb 不對。", "Invalid 8va/8vb."));
  return { errors, warnings };
}

// ---- 8va、8vb ----

/** 每個八度記號蓋到的項目 id；起訖不在同一聲部或順序相反的略過。 */
function ottavaRanges(score) {
  if (!score.ottavas?.length) return [];
  const order = {}, places = new Map();
  for (const voice of score.measures.flatMap((m) => m.voices)) {
    const events = (order[label(voice.key)] ??= []);
    for (const event of voice.events) places.set(event.id, [events, events.push(event.id) - 1]);
  }
  return score.ottavas.flatMap((ottava) => {
    const from = places.get(ottava.from), to = places.get(ottava.to);
    return from && to && from[0] === to[0] && from[1] <= to[1] ? [{ ottava, events: from[0].slice(from[1], to[1] + 1) }] : [];
  });
}

const ottavaShifts = (score) => new Map(ottavaRanges(score).flatMap(({ ottava, events }) => events.map((id) => [id, ottava.kind === "8va" ? 12 : -12])));

const isWhole = (value, low, high) => Number.isInteger(value) && value >= low && value <= high;
const isPitch = (p) => isWhole(p.degree, 1, 7) && isWhole(p.octave, -5, 5) && isWhole(p.alteration, -2, 2);
const isFingerPlace = (p) => p === null || (Number.isInteger(p?.note) && p.note >= 0 && Number.isFinite(p.x) && Number.isFinite(p.y));
const isValue = (v) => BASES.includes(v.base) && isWhole(v.dots, 0, 3) && !(v.triplet && v.dots);

function badEvent(event) {
  if (!isValue(event.value) || event.graceNotes.some((g) => !isValue(g.value))) return say("時值不對", "invalid note length");
  if ([...event.notes, ...event.graceNotes].some((n) => !isPitch(n.pitch))) return say("音高不對", "invalid pitch");
  if (event.articulations?.some((a) => !ARTICULATIONS.some(([name]) => name === a))) return say("奏法不對", "invalid articulation");
  const o = event.ornament;
  if (o != null && !(ORNAMENTS.includes(o.kind) && isWhole(o.alteration ?? 0, -1, 1) && !(o.alteration && TURNS.includes(o.kind)))) return say("裝飾音不對", "invalid ornament");
  if (event.fingeringPositions != null && !(Array.isArray(event.fingeringPositions) && event.fingeringPositions.every(isFingerPlace))) return say("指法的位置不對", "invalid fingering position");
  return null;
}

function badAttribute(m) {
  if (!isWhole(m.timeSignature.beats, 1, 64) || !BASES.includes(m.timeSignature.beatUnit)) return say("拍號不對", "invalid time signature");
  if (!isWhole(m.key.fifths, -7, 7)) return say("調號不對", "invalid key");
  if (m.tempo && (!isWhole(m.tempo.bpm, 1, 1000) || !BASES.includes(m.tempo.beatUnit))) return say("速度不對", "invalid tempo");
  if (!BARLINES.includes(m.barline)) return say("小節線不對", "invalid barline");
  if (m.ending?.some((n) => !isWhole(n, 1, 9))) return say("跳房子不對", "invalid ending");
  if (m.jumps?.some((j) => !JUMPS.includes(j))) return say("跳躍記號不對", "invalid jump mark");
  if (m.voices.some((v) => !["right", "left"].includes(v.key.hand) || !Number.isInteger(v.key.number))) return say("聲部不對", "invalid voice");
  const marks = [...(m.dynamics ?? []), ...(m.pedals ?? []), ...(m.chords ?? [])];
  if (marks.some((k) => !(k.position.numerator >= 0 && k.position.denominator > 0))) return say("記號的位置不對", "invalid mark position");
  if (m.dynamics?.some((d) => !DYNAMICS.includes(d.value)) || m.pedals?.some((p) => !PEDALS.includes(p.value))) return say("強弱或踏板不對", "invalid dynamics or pedal");
  const isTone = (t) => isWhole(t.degree, 1, 7) && isWhole(t.alteration, -2, 2);
  if (m.chords?.some(({ symbol: s }) => !isQuality(s.quality) || !isTone(s.root) || (s.bass && !isTone(s.bass)))) return say("和弦代號不對", "invalid chord symbol");
  return null;
}

const isQuality = (text) => [...text].length <= 16 && QUALITY.test(text);

// ---- 和弦代號 ----

const LETTERS = ["C", "D", "E", "F", "G", "A", "B"];
const tonic = (fifths) => LETTERS.indexOf(KEYS[fifths + 7][0]);

/** 這個音級在調號裡本來的升降。 */
function accidentalOf(degree, fifths) {
  const difference = STEPS[degree - 1] + fifths * 7 - STEPS[(tonic(fifths) + degree - 1) % 7];
  return (((difference + 6) % 12) + 12) % 12 - 6;
}

function toneName(tone, fifths) {
  const accidental = accidentalOf(tone.degree, fifths) + tone.alteration;
  const letter = (tonic(fifths) + tone.degree - 1) % 7;
  if (Math.abs(accidental) <= 1) return LETTERS[letter] + ["b", "", "#"][accidental + 1];
  const names = accidental > 0 ? ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
    : ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
  return names[(((STEPS[letter] + accidental) % 12) + 12) % 12];
}

const chordName = (symbol, fifths) => toneName(symbol.root, fifths) + symbol.quality + (symbol.bass ? `/${toneName(symbol.bass, fifths)}` : "");

/** 從開頭讀一個音名；回傳 [音, 剩下的字]，不是音名時是 null。 */
function readTone(text, fifths) {
  const letter = LETTERS.indexOf(text.charAt(0).toUpperCase());
  if (letter < 0 || !text) return null;
  const written = text[1] === "#" ? 1 : text[1] === "b" ? -1 : 0;
  const degree = ((letter - tonic(fifths) + 7) % 7) + 1;
  const alteration = written - accidentalOf(degree, fifths);
  return Math.abs(alteration) > 2 ? null : [{ degree, alteration }, text.slice(written ? 2 : 1)];
}

function parseChord(name, fifths) {
  const marks = { "♯": "#", "＃": "#", "♭": "b", "／": "/", "－": "-", "＋": "+", "（": "(", "）": ")", "△": "Δ" };
  const text = [...name].filter((c) => !/\s/u.test(c)).map((c) => marks[c] ?? c).join("");
  const bad = () => fail(`看不懂和弦代號「${name.slice(0, 20)}」，請寫成 C、Am7、G7、F#m、C/E 這樣`, `Unknown chord "${name.slice(0, 20)}". Write it like C, Am7, G7, F#m or C/E`);
  const start = readTone(text, fifths);
  if (!start) return bad();
  let [root, quality] = start, bass;
  const slash = quality.lastIndexOf("/");
  const tail = slash < 0 ? null : readTone(quality.slice(slash + 1), fifths);
  if (tail) {
    if (tail[1]) return bad();
    [bass, quality] = [tail[0], quality.slice(0, slash)];
  }
  if (!isQuality(quality)) return bad();
  return { root, quality, ...(bass && { bass }) };
}

// ---- 歌詞 ----

const OPENING = new Set(["「", "『", "（", "《", "〈", "“", "‘", "(", "["]);
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
const characters = (text) => (segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : [...text]);

function isIdeographic(character) {
  const c = character.codePointAt(0);
  return c === 0x3005 || c === 0x3007 || (c >= 0x3040 && c <= 0x30ff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff)
    || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0x20000 && c <= 0x3ffff);
}

/** 每個音符要填的字；null 是不填字。中日韓一字一音，其他以空白分詞、`-` 分音節，標點附在前一個字。 */
function syllables(text) {
  const result = [];
  let word = "", prefix = "";
  const flush = () => { if (word) { result.push(prefix + word); word = prefix = ""; } };
  for (const c of characters(text)) {
    if (/^\s/u.test(c)) flush();
    else if (c === "_") { flush(); result.push(null); }
    else if (isIdeographic(c)) { flush(); result.push(prefix + c); prefix = ""; }
    else if (OPENING.has(c)) { flush(); prefix += c; }
    else if (c === "-") { if (word) { word += "-"; flush(); } }
    else if (c === "'" || c === "’" || !/^\p{P}/u.test(c)) word += c;
    else if (word) word += c;
    else if (result.length && result.at(-1) !== null) result[result.length - 1] += c;
    else prefix += c;
  }
  flush();
  if (prefix && result.length) result[result.length - 1] = (result.at(-1) ?? "") + prefix;
  return result;
}

const isContinuation = (event) => event.notes.length > 0 && event.notes.every((n) => n.isTiedFromPrevious);
const lyricSlots = (measures) => measures.flatMap((m) => voiceEvents(m, "right", 1)).filter((e) => e.notes.length && !isContinuation(e)).map((e) => e.id);
const lyricLine = (track, slots) => slots.map((id) => track.syllables[id] ?? "_").join(" ");

// ---- 曲譜 → 文字譜 ----

function formatValue({ base, dots, triplet }) {
  if (base === 2 && dots === 0) return " -";
  if (base === 2 && dots === 1) return " - -";
  if (base === 1 && dots === 0) return " - - -";
  if (base <= 2) return `:${base}${".".repeat(dots)}`;
  return "_".repeat(Math.log2(base) - 2) + ".".repeat(dots);
}

const formatPitch = (p) => (p.alteration > 0 ? "#" : "b").repeat(Math.abs(p.alteration)) + p.degree + (p.octave > 0 ? "'" : ",").repeat(Math.abs(p.octave));

function formatEvent(event) {
  const marks = ARTICULATIONS.filter(([name]) => event.articulations?.includes(name)).map(([, symbol]) => symbol).join("");
  const { kind, alteration } = event.ornament ?? {};
  const ornament = kind ? `<${kind}${alteration > 0 ? "#" : alteration < 0 ? "b" : ""}>` : "";
  if (!event.notes.length) return `${ornament}${marks}0${formatValue(event.value)}`;
  const grace = event.graceNotes.map((g) => `${formatPitch(g.pitch)}:${g.value.base}${".".repeat(g.value.dots)}`).join(" ");
  const notes = event.notes.map((n) => (n.isTiedFromPrevious ? "~" : "") + formatPitch(n.pitch));
  return ornament + marks + (grace && `{${grace}}`) + (notes.length === 1 ? notes[0] : `(${notes.join(" ")})`) + formatValue(event.value);
}

/** 三連音整組用 [ ] 括起來：從第一個三連音時值累加，回到二等分的格子上就是一組。 */
function formatEvents(events) {
  let sum = null;
  return events.map((event, i) => {
    if (!event.value.triplet) { sum = null; return formatEvent(event); }
    const opens = sum === null;
    sum = add(sum ?? [0, 1], lengthOf(event.value));
    const closes = isDyadic(sum) || !events[i + 1]?.value.triplet;
    if (closes) sum = null;
    return (opens ? "[" : "") + formatEvent(event) + (closes ? "]" : "");
  }).join(" ");
}

function formatMarks(marks, measure, nameOf) {
  return marks.map((mark) => {
    const beat = add(frac(mark.position.numerator * measure.timeSignature.beatUnit, mark.position.denominator), [1, 1]);
    return `${nameOf(mark)}@${show(beat)}`;
  }).join(" ");
}

const formatChords = (measure) => formatMarks(measure.chords ?? [], measure, (c) => chordName(c.symbol, measure.key.fifths));

function formatChanges(measures) {
  return measures.flatMap((m, i) => {
    const items = [], before = measures[i - 1];
    if (before) {
      if (m.key.fifths !== before.key.fifths) items.push(`key 1=${KEYS[m.key.fifths + 7]}`);
      if (!same(timeOf(m), timeOf(before))) items.push(`time ${timeOf(m).join("/")}`);
      if (m.tempo) items.push(`tempo ${m.tempo.bpm}`);
    }
    if (m.ending) items.push(`ending ${m.ending.join("+")}`);
    if (m.jumps?.length) items.push(`jump ${m.jumps.join("+")}`);
    if (m.chords?.length) items.push(`chords ${formatChords(m)}`);
    if (m.dynamics?.length) items.push(`dynamics ${formatMarks(m.dynamics, m, (d) => d.value)}`);
    if (m.pedals?.length) items.push(`pedal ${formatMarks(m.pedals, m, (p) => p.value)}`);
    if (m.barline !== "normal") items.push(`barline ${m.barline}`);
    return items.length ? [`measure ${i + 1}: ${items.join(", ")}`] : [];
  });
}

const timeOf = (m) => [m.timeSignature.beats, m.timeSignature.beatUnit];

/** 整首寫成文字譜。 */
export function toText(score) {
  const { measures } = score, first = measures[0];
  const lines = [`title: ${score.metadata.title}`, `measures: 1-${measures.length}`, `key: 1=${KEYS[first.key.fifths + 7]}`, `time: ${timeOf(first).join("/")}`];
  if (first.tempo) lines.push(`tempo: ${first.tempo.bpm}`);
  lines.push(...formatChanges(measures));
  const keys = new Map(measures.flatMap((m) => m.voices).filter((v) => v.events.length).map((v) => [label(v.key), v.key]));
  for (const key of [...keys.values()].sort(compareKeys)) {
    lines.push(`${label(key)} | ${measures.map((m) => formatEvents(voiceEvents(m, key.hand, key.number))).join(" | ")} |`);
  }
  const slots = lyricSlots(measures);
  for (const track of score.lyricTracks) lines.push(`L${track.verseNumber} [${track.kind}] ${lyricLine(track, slots)}`);
  return lines.join("\n");
}

/** 文字譜寫不出的內容，給使用者看的說明。 */
export function omissions(score) {
  const events = score.measures.flatMap((m) => m.voices.flatMap((v) => v.events));
  const line = lyricSlots(score.measures), slots = new Set(line);
  const crowded = score.lyricTracks.filter((t) => !same(syllables(lyricLine(t, line)), line.map((id) => t.syllables[id] ?? null)));
  const offSlots = score.lyricTracks.reduce((n, t) => n + Object.keys(t.syllables).filter((id) => !slots.has(id)).length, 0);
  return [
    [say("副標題、作者或版權", "subtitle, credits or copyright"), ["subtitle", "lyricist", "composer", "copyright"].filter((k) => score.metadata[k]).length],
    [say("力度", "velocity"), events.filter((e) => e.velocity != null).length],
    [say("指法", "fingering"), events.filter((e) => e.fingering.length).length],
    [say("琶音", "arpeggio"), events.filter((e) => e.hasArpeggio).length],
    [say("圓滑線", "slurs"), score.slurs.length],
    ["8va／8vb", ottavaRanges(score).length],
    [say("右手旋律以外的歌詞", "lyrics outside the right-hand melody"), offSlots],
    [say("一個音上有好幾個字的歌詞", "lyrics with several words on one note"), crowded.length],
  ].filter(([, count]) => count).map(([name]) => name);
}

// ---- 文字譜的音符 ----

const fixMarks = { "｜": "|", "’": "'", "‘": "'", "′": "'", "，": ",", "（": "(", "）": ")", "＃": "#", "♯": "#", "♭": "b", "–": "-", "—": "-", "−": "-",
  "～": "~", "＿": "_", "：": ":", "＜": "<", "＞": ">", "＊": "*", "＾": "^" };

/** 讀一個聲部的文字，每個小節回傳一組項目。`first` 是第一個小節的號碼，寫錯時好指出位置。 */
function parseMeasures(text, name, first) {
  let pieces = text.split("|");
  if (pieces.length > 1 && !pieces[0].trim()) pieces = pieces.slice(1);
  if (pieces.length > 1 && !pieces.at(-1).trim()) pieces = pieces.slice(0, -1);
  return pieces.map((piece, i) => parseMeasure(piece, (zh, en) => fail(`${name} 第 ${first + i} 小節：${zh}`, `${name} measure ${first + i}: ${en}`)));
}

function parseMeasure(text, bad) {
  let at = 0;
  const skip = () => { while (at < text.length && /\s/u.test(text[at])) at += 1; };
  const take = (c) => text[at] === c && !!(at += 1);
  const count = (c) => { let n = 0; while (take(c)) n += 1; return n; };
  const boundary = (inTriplet) => {
    const c = text[at];
    if (c !== undefined && !/\s/u.test(c) && !(inTriplet && c === "]")) bad(`音符後面有無法辨識的「${c}」；音符之間請空一格`, `unexpected "${c}" after a note; put a space between notes`);
  };
  const pitch = () => {
    const sharps = count("#"), flats = sharps ? 0 : count("b");
    const degree = "1234567".indexOf(text[at] ?? "x") + 1;
    if (!degree) bad(`應該是 1～7，卻是「${text[at] ?? "小節結尾"}」`, `expected 1-7 but found "${text[at] ?? "end of measure"}"`);
    at += 1;
    const up = count("'"), down = up ? 0 : count(",");
    const result = { degree, octave: up - down, alteration: sharps - flats };
    if (!isPitch(result)) bad("升降或八度記號太多", "too many accidentals or octave marks");
    return result;
  };
  const duration = (allowsDashes) => {
    let base = 4;
    if (take(":")) {
      const digits = /^\d*/.exec(text.slice(at))[0];
      at += digits.length;
      base = Number(digits);
    } else base = 4 << Math.min(count("_"), 8);
    const dots = count(".");
    let dashes = 0;
    while (allowsDashes) {
      const saved = at;
      skip();
      if (!take("-")) { at = saved; break; }
      dashes += 1;
    }
    if (dashes && (base !== 4 || dots || dashes > 3)) bad("增時線「-」只能接在四分音符後面，最多 3 條", 'dashes "-" can only follow a quarter note, up to 3');
    const value = dashes === 1 ? { base: 2, dots: 0 } : dashes === 2 ? { base: 2, dots: 1 } : dashes === 3 ? { base: 1, dots: 0 } : { base, dots };
    if (!isValue(value)) bad("時值不對", "invalid note length");
    return value;
  };
  const note = () => { const isTiedFromPrevious = take("~"); return { id: newID(), isTiedFromPrevious, pitch: pitch() }; };
  const group = (close, read) => {
    const items = [];
    for (skip(); !take(close); skip()) {
      if (at >= text.length) bad(`缺少「${close}」`, `missing "${close}"`);
      items.push(read());
    }
    return items;
  };
  const readOrnament = () => {
    const name = /^[^>\s]*/u.exec(text.slice(at))[0];
    at += name.length;
    if (!take(">")) bad("裝飾音缺少 >", "an ornament is missing >");
    const alteration = name.endsWith("#") ? 1 : name.endsWith("b") ? -1 : 0;
    const plain = (alteration ? name.slice(0, -1) : name).toLowerCase();
    const kind = ORNAMENTS.find((o) => o.toLowerCase() === plain);
    if (!kind || (alteration && TURNS.includes(kind))) bad(`裝飾音只能是 ${ORNAMENTS.join(" ")}，卻是「${name.slice(0, 40)}」`, `an ornament must be one of ${ORNAMENTS.join(" ")}, not "${name.slice(0, 40)}"`);
    return { kind, ...(alteration && { alteration }) };
  };
  const event = (inTriplet) => {
    const ornament = take("<") ? readOrnament() : null;
    const marks = [];
    for (let m; (m = ARTICULATIONS.find(([, symbol]) => symbol === text[at])); at += 1) marks.push(m[0]);
    if (new Set(marks).size !== marks.length) bad("奏法記號重複了", "an articulation is repeated");
    const graceNotes = take("{") ? group("}", () => ({ pitch: pitch(), value: /[:_]/.test(text[at] ?? "") ? duration(false) : { base: 16, dots: 0 } })) : [];
    let notes = [];
    if (take("(")) {
      notes = group(")", note);
      if (!notes.length) bad("和弦是空的", "a chord is empty");
    } else if (!take("0")) notes = [note()];
    else if (ornament) bad("休止符不能有裝飾音", "a rest cannot have an ornament");
    else if (graceNotes.length || marks.some((m) => m !== "fermata")) bad("休止符只能有延長記號 ^", "a rest can only have a fermata ^");
    const value = duration(true);
    if (inTriplet && value.dots) bad("三連音裡不能有附點", "triplets cannot contain dots");
    boundary(inTriplet);
    notes.sort((a, b) => midi(a.pitch) - midi(b.pitch));
    const articulations = ARTICULATIONS.map(([name]) => name).filter((name) => marks.includes(name));
    return { id: newID(), value: inTriplet ? { ...value, triplet: true } : value, notes, graceNotes, fingering: [], hasArpeggio: false, ...(ornament && { ornament }), ...(articulations.length && { articulations }) };
  };
  const events = [];
  let inTriplet = false;
  for (skip(); at < text.length; skip()) {
    if (text[at] === "[") {
      if (inTriplet) bad("三連音裡不能再有 [", "triplets cannot be nested");
      at += 1;
      inTriplet = true;
      skip();
    }
    events.push(event(inTriplet));
    skip();
    if (inTriplet && take("]")) { inTriplet = false; boundary(false); }
    if (events.length > 512) bad("小節內項目太多", "too many notes in one measure");
  }
  if (inTriplet) bad("三連音缺少 ]", "a triplet is missing ]");
  return events;
}

// ---- 整頁文字譜 ----

/** 讀出整頁文字，不套用。有程式碼框時只讀框內；認不得的行放在 `ignored`。 */
export function parsePage(text) {
  if (text.length > MAX_TEXT) fail("內容太長。", "The text is too long.");
  const { lines, isFenced } = scoreLines(text);
  const page = { title: null, range: null, header: {}, changes: [], voices: [], lyrics: [], ignored: [] };
  const unlabeled = [];
  for (const line of lines.filter(Boolean)) {
    const lyric = readLyric(line);
    if (lyric && !lyric.hasKind) unlabeled.push(lyric);
    else if (lyric) addLyric(page, lyric);
    else if (!readLine(page, line)) {
      if (isFenced) fail(`看不懂這一行：${line.slice(0, 60)}`, `Cannot read this line: ${line.slice(0, 60)}`);
      page.ignored.push(line);
    }
  }
  const labeled = new Set(page.lyrics.filter((l) => l.kind === "verse").map((l) => l.verse));
  for (const lyric of unlabeled) if (isFenced || !labeled.has(lyric.verse)) addLyric(page, lyric);
  if (!page.voices.length && !page.lyrics.length && !page.changes.length && page.title === null) {
    fail("找不到數譜。請貼上從 title: 開始的整段內容。", "No score was found. Paste everything starting from title:");
  }
  return page;
}

function scoreLines(text) {
  const all = text.replace(/^\uFEFF/, "").split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map((line) => line.trim());
  const blocks = [];
  let current = null;
  for (const line of all) {
    if (line.startsWith("```")) {
      if (current) { blocks.push(current); current = null; } else current = [];
    } else current?.push(line);
  }
  if (current) fail("內容沒有複製完整：程式碼框沒有結尾。", "The text is incomplete: a code block has no end.");
  const scores = blocks.filter((block) => block.some((line) => readVoice(line) || readLyric(line)));
  if (scores.length > 1) fail(`裡面有 ${scores.length} 份譜，請只留一份。`, `There are ${scores.length} scores. Keep only one.`);
  return scores.length ? { lines: scores[0], isFenced: true } : { lines: all.filter((line) => !line.startsWith("```")), isFenced: false };
}

function readVoice(line) {
  const bar = line.search(/[|｜]/);
  if (bar < 0) return null;
  const match = /^(RH|LH)([1-8]?)$/.exec(line.slice(0, bar).toUpperCase().replace(/[\s:：]/gu, ""));
  if (!match) return null;
  return { key: { hand: match[1] === "RH" ? "right" : "left", number: Number(match[2] || 1) }, text: [...line.slice(bar)].map((c) => fixMarks[c] ?? c).join("") };
}

function readLyric(line) {
  const match = /^[Ll](\d{1,2})(?=[\s:：[]|$)(.*)$/u.exec(line);
  if (!match || match[1] === "0" || match[1] === "00") return null;
  const verse = Number(match[1]), body = match[2].trim(), withoutColon = (t) => t.replace(/^[:：]/, "").trim();
  const labeled = /^\[([^\]]*)\](.*)$/u.exec(body);
  if (labeled) {
    const kind = labeled[1].trim().toLowerCase();
    if (!LYRIC_KINDS.includes(kind)) fail(`歌詞要寫成 L${verse} [verse] …，看不懂「[${labeled[1].slice(0, 40)}]」。`, `Write lyrics as L${verse} [verse] …; "[${labeled[1].slice(0, 40)}]" is unknown.`);
    return { kind, verse, text: withoutColon(labeled[2].trim()), hasKind: true };
  }
  const text = withoutColon(body);
  return text ? { kind: "verse", verse, text, hasKind: false } : null;
}

function addLyric(page, lyric) {
  const found = page.lyrics.find((l) => l.kind === lyric.kind && l.verse === lyric.verse);
  if (found) found.text += ` ${lyric.text}`;
  else page.lyrics.push({ ...lyric });
}

function readLine(page, line) {
  const voice = readVoice(line);
  if (voice) {
    const found = page.voices.find((v) => same(v.key, voice.key));
    if (found) found.lines.push(voice.text);
    else page.voices.push({ key: voice.key, lines: [voice.text] });
    return true;
  }
  const match = /^([^:：]*)[:：](.*)$/u.exec(line);
  if (!match) return false;
  const name = match[1].trim().toLowerCase(), value = match[2].trim();
  if (name === "title") page.title = value;
  else if (name === "measures") {
    const ends = /^(\d+)(?:\s*[-–～]\s*(\d+))?$/u.exec(value);
    const range = ends && [Number(ends[1]), Number(ends[2] ?? ends[1])];
    if (!range || range[0] < 1 || range[1] < range[0]) fail(`measures 要寫成 1-8 這樣的範圍，卻是「${value.slice(0, 40)}」。`, `Write measures as a range like 1-8, not "${value.slice(0, 40)}".`);
    page.range = range;
  } else if (["key", "time", "tempo"].includes(name)) readItem(`${name} ${value}`, page.header);
  else if (name !== "not shown") {
    const number = /^measure\s+(\d+)$/.exec(name);
    if (!number) return false;
    const change = { measure: Number(number[1]) };
    for (const item of value.split(/[,，]/).map((t) => t.trim()).filter(Boolean)) readItem(item, change);
    page.changes.push(change);
  }
  return true;
}

function readItem(item, change) {
  const [, name, rest] = /^(\S*)\s*(.*)$/su.exec(item), value = rest.trim(), shown = value.slice(0, 40);
  const oneOf = (list, text, zh, en) => list.includes(text) ? text : fail(`${zh}只能是 ${list.join("、")}，卻是「${text.slice(0, 40)}」。`, `${en} must be one of ${list.join(", ")}, not "${text.slice(0, 40)}".`);
  switch (name.toLowerCase()) {
    case "key": {
      const index = KEYS.indexOf(value.replaceAll("1=", ""));
      if (index < 0) fail(`調號要寫成 1=G 這樣，卻是「${shown}」。`, `Write the key like 1=G, not "${shown}".`);
      change.fifths = index - 7;
      break;
    }
    case "time": {
      const match = /^(\d+)\/(\d+)$/.exec(value);
      if (!match || !isWhole(Number(match[1]), 1, 64) || !BASES.includes(Number(match[2]))) fail(`拍號要寫成 4/4 這樣，卻是「${shown}」。`, `Write the time signature like 4/4, not "${shown}".`);
      change.time = { beats: Number(match[1]), beatUnit: Number(match[2]) };
      break;
    }
    case "tempo":
      if (!/^\d+$/.test(value) || !isWhole(Number(value), 1, 1000)) fail(`速度要是 1～1000 的數字，卻是「${shown}」。`, `The tempo must be a number from 1 to 1000, not "${shown}".`);
      change.bpm = Number(value);
      break;
    case "barline": change.barline = oneOf(BARLINES, value, "小節線", "A barline"); break;
    case "ending": {
      const numbers = value === "none" ? [] : value.split("+").map((n) => Number(n.trim() || NaN));
      if (numbers.some((n) => !isWhole(n, 1, 9))) fail(`跳房子要寫成 ending 1 或 ending 1+2，卻是「${shown}」。`, `Write endings like "ending 1" or "ending 1+2", not "${shown}".`);
      change.ending = [...new Set(numbers)].sort((a, b) => a - b);
      break;
    }
    case "jump": {
      const plain = (t) => t.toLowerCase().replace(/[ .]/g, "");
      const marks = value === "none" ? [] : value.split("+").map((t) => JUMPS.find((j) => plain(j) === plain(t)) ?? oneOf(JUMPS, t, "跳躍記號", "A jump mark"));
      if (marks.filter((m) => RETURNS.includes(m)).length > 1) fail("一個小節只能有一個 D.C. 或 D.S.。", "A measure can have only one D.C. or D.S.");
      change.jumps = JUMPS.filter((j) => marks.includes(j));
      break;
    }
    case "chords": change.chords = readTimed(value, "chords C@1 G7@3"); break;
    case "dynamics": change.dynamics = readTimed(value, "dynamics p@1 cresc@3").map((m) => ({ ...m, name: oneOf(DYNAMICS, m.name.toLowerCase(), "強弱", "Dynamics") })); break;
    case "pedal": change.pedals = readTimed(value, "pedal down@1 up@4").map((m) => ({ ...m, name: oneOf(PEDALS, m.name.toLowerCase(), "踏板", "The pedal") })); break;
    default: fail(`看不懂「${item.slice(0, 40)}」。`, `Cannot read "${item.slice(0, 40)}".`);
  }
}

/** `C@1 G7@3`：名稱與第幾拍；`none` 是清除。 */
function readTimed(value, usage) {
  if (value === "none") return [];
  const items = value.split(/\s+/u).filter(Boolean).map((text) => {
    const match = /^([^@]*)@(\d+)(?:\/(\d+))?$/u.exec(text);
    const top = Number(match?.[2]), bottom = Number(match?.[3] ?? 1);
    if (!match || !isWhole(top, 1, 10_000) || !isWhole(bottom, 1, 1_000) || top < bottom) {
      fail(`要寫成 ${usage}（@ 後面是第幾拍），卻是「${text.slice(0, 40)}」。`, `Write it like "${usage}" (the beat follows @), not "${text.slice(0, 40)}".`);
    }
    return { name: match[1], beat: frac(top, bottom) };
  });
  return items.length ? items : fail(`要寫成 ${usage}。`, `Write it like "${usage}".`);
}

// ---- 文字譜 → 曲譜 ----

/** 用文字譜建立新曲。 */
export function newScore(page) {
  if (!page.title) fail("新曲譜要寫 title: 曲名。", "A new score needs a title: line.");
  if (!page.voices.length) fail("新曲譜沒有音符（RH | … |）。", "A new score needs notes (RH | … |).");
  if ((page.range?.[0] ?? 1) !== 1) fail("新曲譜要從第 1 小節寫起。", "A new score must start at measure 1.");
  const first = { ...blankMeasure("1", page.header.time ?? { beats: 4, beatUnit: 4 }, { fifths: page.header.fifths ?? 0 }), barline: "final", tempo: { bpm: page.header.bpm ?? 80, beatUnit: 4 } };
  const blank = { metadata: { title: page.title, subtitle: "", lyricist: "", composer: "", copyright: "", notes: [] }, measures: [first], lyricTracks: [], slurs: [] };
  const score = revise(blank, page);
  // 只寫一隻手的弱起小節，另一手的休止符要一樣短，播放才不會多等幾拍。
  const start = score.measures[0], isWritten = (v) => page.voices.some((p) => same(p.key, v.key));
  const written = start.voices.find(isWritten), length = totalLength(written?.events ?? []);
  if (length[0] > 0 && compare(length, measureLength(start)) < 0 && isDyadic(length)) {
    for (const voice of start.voices) if (!isWritten(voice)) voice.events = rests(length);
  }
  return score;
}

/** 把文字譜套用到現有的曲譜；沒寫到的內容維持原樣。 */
export function revise(original, page) {
  const score = copyOf(original), total = original.measures.length;
  const declared = page.range ?? [1, total];
  if (declared[0] > total + 1) fail(`曲譜只有 ${total} 小節，不能從第 ${declared[0]} 小節寫起。`, `The score has only ${total} measures, so the text cannot start at measure ${declared[0]}.`);
  const start = declared[0] - 1;
  const voices = page.voices.map(({ key, lines }) => ({ key, measures: readVoiceLines(lines, label(key), start) }));
  const last = Math.max(declared[1], start + countMeasures(voices, declared, total));
  if (last > MAX_MEASURES) fail(`最多 ${MAX_MEASURES} 個小節。`, `The limit is ${MAX_MEASURES} measures.`);
  while (score.measures.length < last) appendMeasure(score);
  if (page.title) score.metadata.title = page.title;
  applyChange(score, page.header, start, last);
  for (const change of [...page.changes].sort((a, b) => a.measure - b.measure)) {
    if (change.measure <= start || change.measure > last) fail(`第 ${change.measure} 小節不在這次的範圍內。`, `Measure ${change.measure} is outside the given range.`);
    applyChange(score, change, change.measure - 1, last);
  }
  for (const voice of voices) voice.measures.forEach((events, i) => replaceEvents(score.measures[start + i], voice.key, events));
  dropOrphans(score, original);
  writeLyrics(score, page.lyrics, start, last, original);
  return score;
}

function readVoiceLines(lines, name, start) {
  return lines.reduce((all, line) => [...all, ...parseMeasures(line, name, start + all.length + 1)], []);
}

function countMeasures(voices, declared, total) {
  const expected = declared[1] - declared[0] + 1;
  if (!voices.length) return expected;
  const [first] = voices, other = voices.find((v) => v.measures.length !== first.measures.length), count = first.measures.length;
  if (other) {
    const [a, b] = [first, other].map((v) => [label(v.key), v.measures.length]);
    fail(`各聲部的小節數不同：${a[0]} 有 ${a[1]} 小節，${b[0]} 有 ${b[1]} 小節。`, `The parts have different numbers of measures: ${a[0]} has ${a[1]} and ${b[0]} has ${b[1]}.`);
  }
  if (count !== expected && !(declared[1] >= total && count > expected)) {
    fail(`應該有 ${expected} 小節（第 ${declared.join("～")} 小節），實際是 ${count} 小節。`, `Expected ${expected} measures (${declared.join("-")}) but found ${count}.`);
  }
  return count;
}

const emptyEvent = (base) => ({ id: newID(), value: { base, dots: 0 }, notes: [], graceNotes: [], fingering: [], hasArpeggio: false });

/** 填滿一段時間的休止符；對齊拍點，最長是四分。 */
function rests(length) {
  const end = (length[0] * 64) / length[1], result = [];
  for (let position = 0; position < end;) {
    let size = 16;
    while (size > end - position || position % size) size /= 2;
    result.push(emptyEvent(64 / size));
    position += size;
  }
  return result;
}

function blankMeasure(number, timeSignature, key) {
  const length = frac(timeSignature.beats, timeSignature.beatUnit);
  return { id: newID(), number, timeSignature: { ...timeSignature }, key: { ...key }, barline: "normal", voices: ["right", "left"].map((hand) => ({ key: { hand, number: 1 }, events: rests(length) })) };
}

function appendMeasure(score) {
  const current = score.measures.at(-1), start = Number(score.measures[0].number);
  const isNumbered = Number.isInteger(start) && score.measures.every((m, i) => m.number === String(start + i));
  const added = blankMeasure(String(isNumbered ? start + score.measures.length : score.measures.length), current.timeSignature, current.key);
  if (current.barline === "final") { added.barline = "final"; current.barline = "normal"; }
  score.measures.push(added);
}

/** 調號與拍號改到下一個變化為止，但不超出這次的範圍。 */
function applyChange(score, change, index, last) {
  const { measures } = score, first = measures[index];
  const until = (isSame) => { let end = index; while (end < last && isSame(measures[end])) end += 1; return measures.slice(index, end); };
  if (change.fifths !== undefined && change.fifths !== first.key.fifths) {
    const old = first.key.fifths;
    for (const m of until((m) => m.key.fifths === old)) m.key = { fifths: change.fifths };
  }
  if (change.time && !same(Object.values(change.time), timeOf(first))) {
    const old = timeOf(first);
    for (const m of until((m) => same(timeOf(m), old))) {
      m.timeSignature = { ...change.time };
      // 拍號變短後，超出小節的記號一起拿掉。
      for (const name of ["chords", "dynamics", "pedals"]) setList(m, name, (m[name] ?? []).filter((mark) => compare(positionOf(mark), measureLength(m)) < 0));
    }
  }
  const tempo = measures.slice(0, index + 1).findLast((m) => m.tempo)?.tempo;
  if (change.bpm && change.bpm !== tempo?.bpm) first.tempo = { bpm: change.bpm, beatUnit: tempo?.beatUnit ?? 4 };
  if (change.barline) first.barline = change.barline;
  if (change.ending) setList(first, "ending", change.ending);
  if (change.jumps) setList(first, "jumps", change.jumps);
  writeMarks(first, change, index + 1);
}

function setList(target, name, items) {
  if (items.length) target[name] = items;
  else delete target[name];
}

function writeMarks(measure, change, number) {
  const place = (marks, twice, isSameKind = () => true) => marks.map(({ name, beat }, i) => {
    const position = frac((beat[0] - beat[1]), beat[1] * measure.timeSignature.beatUnit);
    if (compare(position, measureLength(measure)) >= 0) fail(`第 ${number} 小節沒有 ${name} 指定的拍子。`, `Measure ${number} does not have the beat given for ${name}.`);
    if (marks.slice(0, i).some((m) => same(m.beat, beat) && isSameKind(m.name, name))) fail(`第 ${number} 小節同一拍有兩個${twice[0]}。`, `Measure ${number} has two ${twice[1]} on one beat.`);
    return { name, position: asPosition(position) };
  });
  const byPosition = (a, b) => compare(positionOf(a), positionOf(b));
  const isLevel = (name) => LEVELS.includes(name), order = (name) => (isLevel(name) ? 0 : name === "end" ? 1 : 2);
  if (change.dynamics) {
    const marks = place(change.dynamics, ["強弱記號", "dynamics"], (a, b) => isLevel(a) === isLevel(b));
    setList(measure, "dynamics", marks.map((m) => ({ position: m.position, value: m.name })).sort((a, b) => byPosition(a, b) || order(a.value) - order(b.value)));
  }
  if (change.pedals) setList(measure, "pedals", place(change.pedals, ["踏板記號", "pedal marks"]).map((m) => ({ position: m.position, value: m.name })).sort(byPosition));
  if (change.chords) {
    const chords = place(change.chords, ["和弦代號", "chords"]).map((m) => ({ position: m.position, symbol: parseChord(m.name, measure.key.fifths) })).sort(byPosition);
    // 比較寫出來的樣子：重升、重降會寫成同音的另一個音名，不能因此當成有改。
    if (formatChords({ ...measure, chords }) !== formatChords(measure)) setList(measure, "chords", chords);
  }
}

/** 起拍相同的音沿用原本的 id，歌詞才會保留；音高也相同時，連同文字譜寫不出的力度、指法與它的位置、琶音一起保留。 */
function replaceEvents(measure, key, events) {
  if (!events.length && !voiceEvents(measure, key.hand, key.number).length) return; // 不留空的聲部
  const originals = new Map();
  let onset = [0, 1];
  for (const event of voiceEvents(measure, key.hand, key.number)) {
    if (!originals.has(show(onset))) originals.set(show(onset), event);
    onset = add(onset, lengthOf(event.value));
  }
  onset = [0, 1];
  const merged = events.map((event) => {
    const old = originals.get(show(onset));
    onset = add(onset, lengthOf(event.value));
    return old && !old.notes.length === !event.notes.length ? inherit(event, old) : event;
  });
  measure.voices = [...measure.voices.filter((v) => !same([v.key.hand, v.key.number], [key.hand, key.number])), { key, events: merged }].sort((a, b) => compareKeys(a.key, b.key));
}

function inherit(event, old) {
  const pitches = (e) => e.notes.map((n) => [n.pitch.degree, n.pitch.octave, n.pitch.alteration]);
  const isSame = same(pitches(event), pitches(old));
  const moved = isSame && old.fingeringPositions?.some(Boolean) && old.fingering.map((_, i) => old.fingeringPositions[i] ?? null);
  return {
    ...event, id: old.id, ...(moved && { fingeringPositions: moved }), ...(old.velocity != null && { velocity: old.velocity }), fingering: isSame ? old.fingering : [], hasArpeggio: isSame && old.hasArpeggio,
    notes: isSame ? event.notes.map((n, i) => ({ ...n, id: old.notes[i].id })) : event.notes,
  };
}

/** 音符被刪除時，掛在上面的歌詞與圓滑線一起移除；8va 縮到還在的音，其餘的音才不會突然差八度。 */
function dropOrphans(score, original) {
  const known = new Set(score.measures.flatMap((m) => m.voices.flatMap((v) => v.events.map((e) => e.id))));
  for (const track of score.lyricTracks) track.syllables = Object.fromEntries(Object.entries(track.syllables).filter(([id]) => known.has(id)));
  score.slurs = score.slurs.filter((s) => known.has(s.from) && known.has(s.to));
  if (!score.ottavas) return;
  const ranges = ottavaRanges(original);
  setList(score, "ottavas", score.ottavas.flatMap((ottava) => {
    if (known.has(ottava.from) && known.has(ottava.to)) return [ottava];
    const kept = ranges.find((r) => same(r.ottava, ottava))?.events.filter((id) => known.has(id)) ?? [];
    return kept.length ? [{ ...ottava, from: kept[0], to: kept.at(-1) }] : [];
  }));
}

function writeLyrics(score, lines, start, last, original) {
  const slots = lyricSlots(score.measures.slice(start, last)), oldSlots = lyricSlots(original.measures.slice(start, last));
  const words = (text) => text.split(/\s+/u).filter(Boolean);
  for (const line of lines) {
    let track = score.lyricTracks.find((t) => t.kind === line.kind && t.verseNumber === line.verse);
    const old = original.lyricTracks.find((t) => t.id === track?.id);
    // 沒改的歌詞不重寫：一個音上有幾個字時，文字譜表達不完整，重寫反而會弄壞。
    if (old && same(slots, oldSlots) && same(words(lyricLine(old, oldSlots)), words(line.text))) continue;
    const found = syllables(line.text);
    if (found.length !== slots.length) {
      fail(`L${line.verse} 歌詞：有 ${found.length} 個字，但可以填字的音有 ${slots.length} 個。不填字的音請寫 _。`,
        `L${line.verse} lyrics: ${found.length} syllables for ${slots.length} notes. Write _ for a note without a syllable.`);
    }
    if (!track) {
      track = { id: newID(), kind: line.kind, verseNumber: line.verse, syllables: {} };
      score.lyricTracks.push(track);
    }
    slots.forEach((id, i) => { if (found[i]) track.syllables[id] = found[i]; else delete track.syllables[id]; });
  }
}
