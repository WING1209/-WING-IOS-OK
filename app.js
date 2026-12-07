// WING STEM SEPARATOR Ver.2.01 - iOS crash-loop fix edition
// 変更点:
//  1) 起動時の自動再開を廃止（クラッシュ→再読込→再クラッシュの無限ループを防止）
//  2) デコードは最初の1回だけ。結果を30秒ごとの小さなInt16データにしてIndexedDBへ保存し、
//     全体のAudioBufferを破棄。再開時は巨大なデコードをせず、必要な区間だけ読む
//  3) AudioContext({sampleRate:44100}) でデコード時に直接リサンプル（normalizeの二重コピー廃止）
//  4) 区間ごとの推論は最大2回まで自動リトライ
//  5) WAV結合はBlob化して逐次メモリ解放。保存はユーザーのタップで実行（iOSのDL制限対策）
const VERSION = "2.01";
const RATE = 44100, CORE_SECONDS = 30, CONTEXT_SECONDS = 2, MAX_RETRY = 2;
const DB_NAME = "wing-stem-jobs-v3", DB_VERSION = 1;

const fileInput = document.getElementById("audioFile"), fileSub = document.getElementById("fileSub");
const runBtn = document.getElementById("runBtn"), statusEl = document.getElementById("status");
const resumeBtn = document.getElementById("resumeBtn"), clearBtn = document.getElementById("clearJobBtn");
const dlBtn = document.getElementById("dl-accompaniment");
let selectedFile = null, worker = null, running = false, latestDone = null, doneFile = null;
const say = s => { statusEl.textContent = s; };
const pause = ms => new Promise(r => setTimeout(r, ms));

/* ---------- IndexedDB ---------- */
function openDb() {
  return new Promise((resolve, reject) => {
    const q = indexedDB.open(DB_NAME, DB_VERSION);
    q.onupgradeneeded = () => {
      const d = q.result;
      if (!d.objectStoreNames.contains("jobs")) d.createObjectStore("jobs", { keyPath: "id" });
      if (!d.objectStoreNames.contains("src")) d.createObjectStore("src", { keyPath: "key" });
      if (!d.objectStoreNames.contains("parts")) d.createObjectStore("parts", { keyPath: "key" });
    };
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
}
async function db(store, mode, fn) {
  const d = await openDb();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode), q = fn(tx.objectStore(store));
    tx.oncomplete = () => { d.close(); resolve(q?.result); };
    tx.onerror = tx.onabort = () => { const e = tx.error || q?.error; d.close(); reject(e); };
  });
}
const putJob = j => db("jobs", "readwrite", s => s.put(j));
const getJobs = () => db("jobs", "readonly", s => s.getAll());
const putSrc = (id, i, rec) => db("src", "readwrite", s => s.put({ key: `${id}:${i}`, jobId: id, index: i, ...rec }));
const getSrc = (id, i) => db("src", "readonly", s => s.get(`${id}:${i}`));
const delSrc = (id, i) => db("src", "readwrite", s => s.delete(`${id}:${i}`));
const putPart = (id, i, buffer) => db("parts", "readwrite", s => s.put({ key: `${id}:${i}`, jobId: id, index: i, buffer }));
const getPart = (id, i) => db("parts", "readonly", s => s.get(`${id}:${i}`));
async function eraseJob(id) {
  const d = await openDb();
  await new Promise((ok, no) => {
    const tx = d.transaction(["jobs", "src", "parts"], "readwrite");
    tx.objectStore("jobs").delete(id);
    for (const name of ["src", "parts"]) {
      const q = tx.objectStore(name).openCursor();
      q.onsuccess = () => { const c = q.result; if (c) { if (c.value.jobId === id) c.delete(); c.continue(); } };
    }
    tx.oncomplete = ok; tx.onerror = () => no(tx.error);
  });
  d.close();
}

/* ---------- Worker ---------- */
function killWorker() { if (worker) { try { worker.terminate(); } catch (_) {} worker = null; } }
function infer(left, right, label) {
  return new Promise((resolve, reject) => {
    killWorker();
    worker = new Worker(`worker.js?v=${VERSION}`, { type: "module" });
    worker.onmessage = e => {
      const d = e.data || {};
      if (d.type === "progress") say(`${label}：${d.message}`);
      else if (d.type === "done") { const a = d.accompaniment; killWorker(); resolve(a); }
      else if (d.type === "error") { killWorker(); reject(new Error(d.message || "Worker error")); }
    };
    worker.onerror = e => { killWorker(); reject(new Error(e.message || "Worker停止")); };
    worker.postMessage({ sampleRate: RATE, left, right }, [left.buffer, right.buffer]);
  });
}

/* ---------- PCM helpers ---------- */
const toI16 = v => { v = v > 1 ? 1 : v < -1 ? -1 : v; return v < 0 ? v * 32768 : v * 32767; };
function pcm16(left, right, from, to) {
  const n = to - from, out = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    out[2 * i] = toI16(left[from + i] || 0);
    out[2 * i + 1] = toI16(right[from + i] || 0);
  }
  return out.buffer;
}
function wavHeader(n) {
  if (n > 0xffffffff - 36) throw Error("WAVの上限サイズ（約4GB）を超えています。");
  const b = new ArrayBuffer(44), v = new DataView(b);
  const s = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  s(0, "RIFF"); v.setUint32(4, 36 + n, true); s(8, "WAVE"); s(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, RATE, true); v.setUint32(28, RATE * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  s(36, "data"); v.setUint32(40, n, true);
  return b;
}

/* ---------- デコード（1回だけ）→ 30秒ごとに保存 ---------- */
async function resampleTo44k(b) {
  const ctx = new OfflineAudioContext(2, Math.ceil(b.duration * RATE), RATE);
  const src = ctx.createBufferSource();
  src.buffer = b; src.connect(ctx.destination); src.start();
  return await ctx.startRendering();
}
async function prepare(job) {
  if (!(job.file instanceof Blob)) throw Error("元音源が保存されていません。もう一度ファイルを選択してください。");
  job.state = "decoding"; await putJob(job);
  say("音源をデコード中です...（この間は画面を閉じないでください）");
  let bytes = await job.file.arrayBuffer();
  const AC = window.AudioContext || window.webkitAudioContext;
  let ctx;
  try { ctx = new AC({ sampleRate: RATE }); } catch (_) { ctx = new AC(); }
  let buf;
  try { buf = await ctx.decodeAudioData(bytes); }
  finally { bytes = null; try { await ctx.close(); } catch (_) {} }
  if (buf.sampleRate !== RATE) buf = await resampleTo44k(buf);

  const total = buf.length, core = CORE_SECONDS * RATE, cx = CONTEXT_SECONDS * RATE;
  const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  job.totalParts = Math.ceil(total / core);
  job.duration = buf.duration;
  for (let i = 0; i < job.totalParts; i++) {
    const cs = i * core, ce = Math.min(total, cs + core);
    const is = Math.max(0, cs - cx), ie = Math.min(total, ce + cx), n = ie - is;
    const seg = new Int16Array(n * 2);          // [左 n個 | 右 n個]
    for (let k = 0; k < n; k++) { seg[k] = toI16(L[is + k]); seg[n + k] = toI16(R[is + k]); }
    await putSrc(job.id, i, { cs, ce, is, ie, buffer: seg.buffer });
    say(`下準備：区間を保存中 ${i + 1}/${job.totalParts}`);
  }
  buf = null;                                    // 巨大なAudioBufferをここで解放
  job.file = null;                               // 元ファイルはもう不要（容量節約）
  job.state = "ready"; job.completedParts = 0;
  await putJob(job);
}

/* ---------- 推論ループ ---------- */
function floatsFrom(buffer, n) {
  const i16 = new Int16Array(buffer), l = new Float32Array(n), r = new Float32Array(n);
  for (let k = 0; k < n; k++) { l[k] = i16[k] / 32768; r[k] = i16[n + k] / 32768; }
  return { l, r };
}
async function runJob(job) {
  if (running) return;
  running = true; runBtn.disabled = true; resumeBtn.disabled = true; dlBtn.disabled = true;
  try {
    if (job.state !== "ready" && job.state !== "processing") await prepare(job);
    job.state = "processing"; await putJob(job);

    for (let i = job.completedParts; i < job.totalParts; i++) {
      const s = await getSrc(job.id, i);
      if (!s?.buffer) throw Error(`区間 ${i + 1} の保存データがありません`);
      const n = s.ie - s.is, label = `ブロック ${i + 1}/${job.totalParts}`;
      let out = null, lastErr = null;
      for (let t = 0; t <= MAX_RETRY && !out; t++) {
        try {
          const { l, r } = floatsFrom(s.buffer, n);   // infer()が転送で消費するので毎回作り直す
          say(`音声分離 ${label}${t ? `（再試行 ${t}）` : ""}...`);
          out = await infer(l, r, label);
        } catch (e) { lastErr = e; killWorker(); await pause(800); }
      }
      if (!out) throw lastErr || Error("推論に失敗しました");

      const buf = pcm16(out.left, out.right, s.cs - s.is, s.ce - s.is);
      out.left = null; out.right = null;
      await putPart(job.id, i, buf);
      await delSrc(job.id, i);
      job.completedParts = i + 1; job.updatedAt = Date.now();
      await putJob(job);
      say(`自動保存済み ${job.completedParts}/${job.totalParts}`);
      await pause(150);
    }
    job.state = "complete"; await putJob(job);
    latestDone = job; doneFile = await buildWavFile(job);
    dlBtn.disabled = false;
    say("完了：下の「SAVE WAV」ボタンを押して保存してください。");
  } catch (e) {
    killWorker();
    say(`中断：${e.message}。「RESUME SAVED JOB」で続きから再開できます。`);
  } finally {
    running = false; resumeBtn.disabled = false; runBtn.disabled = !selectedFile;
  }
}

/* ---------- WAV作成・保存 ---------- */
async function buildWavFile(job) {
  const blobs = []; let size = 0;
  for (let i = 0; i < job.totalParts; i++) {
    const p = await getPart(job.id, i);
    if (!p?.buffer) throw Error(`保存データ ${i + 1} がありません`);
    size += p.buffer.byteLength;
    blobs.push(new Blob([p.buffer]));            // すぐBlob化してJSメモリを手放す
  }
  const name = `${job.name.replace(/\.[^.]+$/, "").trim()}_accompaniment.wav`;
  return new File([wavHeader(size), ...blobs], name, { type: "audio/wav" });
}
async function saveFile(file) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); say("共有メニューから「ファイルに保存」などを選んでください。"); return; }
    catch (e) { if (e.name === "AbortError") return; }
  }
  const url = URL.createObjectURL(file), a = document.createElement("a");
  a.href = url; a.download = file.name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  say("WAVを書き出しました。ダウンロード一覧を確認してください。");
}

/* ---------- UIイベント ---------- */
async function pendingJob() {
  return (await getJobs()).filter(j => j.state !== "complete").sort((a, b) => b.createdAt - a.createdAt)[0];
}
async function start() {
  if (!selectedFile || running) return;
  const job = {
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    name: selectedFile.name, file: selectedFile, totalParts: 0, completedParts: 0,
    state: "init", createdAt: Date.now()
  };
  try { await putJob(job); say("元音源を端末内に保存しました。"); await runJob(job); }
  catch (e) { say(`開始エラー：${e.message}`); runBtn.disabled = false; }
}
async function resume() {
  if (running) return;
  const job = await pendingJob();
  if (!job) { say("再開できる保存済み処理はありません。"); return; }
  fileSub.textContent = `再開：${job.name}`;
  await runJob(job);
}
fileInput.addEventListener("change", e => {
  selectedFile = e.target.files?.[0] || null;
  if (!selectedFile) return;
  if (!/\.(mp3|wav)$/i.test(selectedFile.name)) { selectedFile = null; say("MP3またはWAVを選択してください。"); return; }
  fileSub.textContent = `${selectedFile.name} (${(selectedFile.size / 1048576).toFixed(1)} MB)`;
  runBtn.disabled = false; say("音源を選択しました。開始ボタンを押してください。");
});
runBtn.addEventListener("click", start);
resumeBtn.addEventListener("click", resume);
dlBtn.addEventListener("click", async () => {
  try {
    if (!doneFile && latestDone) doneFile = await buildWavFile(latestDone);
    if (doneFile) await saveFile(doneFile);
  } catch (e) { say(`保存エラー：${e.message}`); }
});
clearBtn.addEventListener("click", async () => {
  if (!confirm("保存済み音源と途中データをすべて削除しますか？")) return;
  for (const j of await getJobs()) await eraseJob(j.id);
  selectedFile = null; latestDone = null; doneFile = null; fileInput.value = "";
  fileSub.textContent = "対応形式: MP3 / WAV"; runBtn.disabled = true; dlBtn.disabled = true;
  say("保存データを削除しました。");
});

/* ---------- 起動（自動再開はしない） ---------- */
(async () => {
  try {
    if (!window.indexedDB) throw Error("IndexedDB非対応");
    try { indexedDB.deleteDatabase("wing-stem-jobs-v2"); } catch (_) {}   // 旧版データを掃除
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    const jobs = await getJobs();
    const pend = jobs.filter(j => j.state !== "complete").sort((a, b) => b.createdAt - a.createdAt)[0];
    const done = jobs.filter(j => j.state === "complete").sort((a, b) => b.createdAt - a.createdAt)[0];
    if (done) { latestDone = done; dlBtn.disabled = false; }
    if (pend) {
      fileSub.textContent = `前回の音源：${pend.name}`;
      say(`前回の処理を検出（${pend.completedParts}/${pend.totalParts}）。「RESUME SAVED JOB」を押すと続きから再開します。`);
    } else if (done) {
      say("前回の処理は完了済みです。「SAVE WAV」で保存できます。");
    } else {
      say(`READY：MP3 / WAVを選択してください（Ver.${VERSION}）。`);
    }
  } catch (e) { say(`初期化エラー：${e.message}`); }
})();
