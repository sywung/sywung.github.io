// 曲譜轉換頁的畫面；轉換規則在 solfano.js。
import { ScoreFileError, check, complete, newScore, omissions, pack, parsePage, readFile, revise, toText, useEnglish } from "./solfano.js";

const $ = (id) => document.getElementById(id);
const wantsEnglish = new URLSearchParams(location.search).get("lang") === "en" || !/^zh/i.test(navigator.language);
let isEnglish = false;
let opened = null; // 正在修改的曲譜（整份資料）；沒有時是新曲
const say = (zh, en) => (isEnglish ? en : zh);

// ---- 語言 ----

const chinese = new Map([...document.querySelectorAll("[data-en]")].map((node) => [node, [...node.childNodes]]));

function setLanguage(english) {
  isEnglish = english;
  useEnglish(english);
  document.documentElement.lang = english ? "en" : "zh-Hant";
  for (const [node, original] of chinese) node.replaceChildren(...(english ? englishNodes(node.dataset.en) : original));
  $("language").textContent = english ? "中文" : "English";
  $("language").lang = english ? "zh-Hant" : "en";
  showState();
}

/** 英文裡的檔名規格也要能點。 */
function englishNodes(text) {
  const [before, after] = text.split("format.txt");
  if (after === undefined) return [text];
  const link = Object.assign(document.createElement("a"), { href: "format.txt", textContent: "format.txt" });
  return [before, link, after];
}

// ---- 畫面 ----

function showState() {
  $("text-label").textContent = opened
    ? say(`正在修改：${opened.score.metadata.title}`, `Editing: ${opened.score.metadata.title}`)
    : say("新曲譜", "New score");
}

function showStatus(text, isProblem = false) {
  $("status").hidden = false;
  $("status").className = isProblem ? "problem" : "";
  $("status").textContent = text;
}

/** 執行一個動作；出錯時把原因顯示出來。 */
async function run(action) {
  try { await action(); } catch (error) {
    if (!(error instanceof ScoreFileError)) console.error(error);
    showStatus(error instanceof ScoreFileError ? error.message : say("沒有轉成功，請換一個檔案試試。", "The conversion failed. Please try another file."), true);
  }
}

function download(content, title, extension) {
  const name = [...(title.replace(/[/\\:*?"<>|\p{Cc}]/gu, " ").trim() || "score")].slice(0, 60).join("");
  // 一般資料的類型，手機才不會把內容直接打開或改掉副檔名。
  const url = URL.createObjectURL(new Blob([content], { type: "application/octet-stream" }));
  const link = Object.assign(document.createElement("a"), { href: url, download: `${name}.${extension}` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return link.download;
}

// ---- 轉換 ----

/** 目前文字框裡的譜；開著原本的曲譜時保留文字寫不出的內容。 */
function currentBox() {
  const page = parsePage($("text").value);
  const box = opened ? { ...opened, score: revise(opened.score, page) } : { score: newScore(page) };
  return { box: complete(box), ignored: page.ignored };
}

async function saveScore({ box, ignored = [] }, intro = "") {
  const file = await pack(box);
  const name = download(file, box.manifest.title, "solfanoz");
  const { warnings } = check(box.score);
  const isNew = complete(box).manifest.minReaderVersion > 6; // App Store 的新版上架後拿掉
  const notes = [...(isNew ? [say("這份曲譜有裝飾音或 8va／8vb，App 0.3.1 打不開，要用更新的版本。", "This score has ornaments or 8va/8vb. App version 0.3.1 cannot open it; a newer version is needed.")] : []),
    ...ignored.map((line) => say(`看不懂而略過：${line.slice(0, 60)}`, `Skipped, not understood: ${line.slice(0, 60)}`)), ...warnings];
  const more = notes.length > 10 ? [say(`還有 ${notes.length - 10} 項`, `${notes.length - 10} more`)] : [];
  showStatus([
    `${intro}${say(`已下載「${name}」，共 ${box.score.measures.length} 小節。用數譜開啟這個檔案就可以了。`, `Downloaded "${name}" with ${box.score.measures.length} measures. Open it in Solfano.`)}`,
    ...(notes.length ? [say("請檢查：", "Please check:"), ...[...notes.slice(0, 10), ...more].map((n) => `• ${n}`)] : []),
  ].join("\n"));
}

function openScore(box) {
  const text = toText(box.score);
  opened = box;
  $("text").value = text;
  showState();
  const name = download(`${text}\n`, box.score.metadata.title || box.manifest.title, "txt");
  const lost = omissions(box.score);
  showStatus([
    say(`已下載「${name}」。可以直接在下面修改，改好按「下載 .solfanoz」。`, `Downloaded "${name}". You can also edit it below, then choose Download .solfanoz.`),
    ...(lost.length ? [say(`文字譜寫不出：${lost.join("、")}。在這個網頁裡修改就會保留。`, `Not shown in the text: ${lost.join(", ")}. They are kept if you edit on this page.`)] : []),
  ].join("\n"));
}

async function openText(text) {
  const page = parsePage(text);
  // 曲名相同，或只寫了一部分，就是正在修改的那一首；不同時當成新曲，才不會把兩首混在一起。
  const isRevision = opened && (page.title === null || page.title === opened.score.metadata.title || (page.range?.[0] ?? 1) > 1);
  if (!isRevision) opened = null;
  $("text").value = text;
  showState();
  await saveScore(currentBox(), isRevision ? say("已套用到正在修改的曲譜。", "Applied to the score you are editing. ") : "");
}

async function openFile(file) {
  const extension = file.name.split(".").pop().toLowerCase();
  if (extension === "eopn") throw new ScoreFileError(say("請直接用數譜開啟 .eopn，再分享成 .solfanoz。", "Open the .eopn file in Solfano, then share it as .solfanoz."));
  if (extension === "solfano") throw new ScoreFileError(say("這是 App 內部用的 .solfano。請在 App 裡打開它，按「分享曲譜檔…」取得 .solfanoz。", "This is the app's internal .solfano format. Open it in the app and use Share Score File… to get a .solfanoz file."));
  if (file.size > 50 * 1024 * 1024) throw new ScoreFileError(say("檔案超過 50 MB。", "The file is larger than 50 MB."));
  let bytes;
  try { bytes = new Uint8Array(await file.arrayBuffer()); } catch { throw new ScoreFileError(say("讀不到這個檔案。", "This file could not be read.")); }
  const text = extension === "solfanoz" ? "" : new TextDecoder().decode(bytes).trim();
  if (extension === "solfanoz" || text.startsWith("SOLFANOZ")) return openScore(await readFile(bytes));
  if (!text.startsWith("{")) return openText(text);
  const box = await readFile(bytes);
  opened = box;
  $("text").value = toText(box.score);
  showState();
  return saveScore({ box });
}

// ---- 操作 ----

$("choose").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", (event) => {
  const [file] = event.target.files;
  if (file) run(() => openFile(file)).finally(() => { event.target.value = ""; });
});
document.addEventListener("dragover", (event) => { event.preventDefault(); $("drop").classList.add("over"); });
document.addEventListener("dragleave", (event) => { if (!event.relatedTarget) $("drop").classList.remove("over"); });
document.addEventListener("drop", (event) => {
  event.preventDefault();
  $("drop").classList.remove("over");
  const [file] = event.dataTransfer.files;
  if (file) run(() => openFile(file));
});
$("make").addEventListener("click", () => run(() => saveScore(currentBox())));
$("save-text").addEventListener("click", () => run(() => {
  const { box } = currentBox();
  showStatus(say(`已下載「${download(`${toText(box.score)}\n`, box.manifest.title, "txt")}」。`, "Text score downloaded."));
}));
$("save-json").addEventListener("click", () => run(() => {
  const { box } = currentBox();
  showStatus(say(`已下載「${download(JSON.stringify(box, null, 1), box.manifest.title, "json")}」。`, "JSON downloaded."));
}));
$("clear").addEventListener("click", () => {
  opened = null;
  $("text").value = "";
  $("status").hidden = true;
  showState();
});
$("language").addEventListener("click", () => setLanguage(!isEnglish));

setLanguage(wantsEnglish);
if (typeof DecompressionStream === "undefined" || !crypto.randomUUID) {
  showStatus(say("這個瀏覽器太舊，請更新後再試（iOS 16.4 以上）。", "This browser is too old. Please update it (iOS 16.4 or later)."), true);
}
