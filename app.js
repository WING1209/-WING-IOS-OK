// WING STEM SEPARATOR Ver.2.04 - iOS memory-safe edition
// 変更点 (2.03 → 2.04):
//  ・SAVE WAV で保存が終わったら、端末内の完成データ・途中データ(IndexedDB/localStorage等)をすべて削除し、
//    ページを再読込して「新規画面」に戻す（AUTO CLEAN。ON/OFF切替可・設定は記憶）
//  ・新しい処理を始める時、前回の完了データが残っていれば先に削除
//  ・DELETE SAVED JOB も同じ完全消去＋新規画面に統一
// 変更点 (2.01 → 2.02):
//  1) 区間を30秒 → 約8秒（前後1.9秒の文脈つき＝約11.8秒）に細分化。
//     1区間がモデル1ブロック(約11.89秒)にちょうど収まり、ワーカーのメモリ使用量が最小になる
//  2) 全体の44.1kHzリサンプル（巨大コピー）を廃止。区間ごとに小さくリサンプル
//  3) ワーカーを使い回してモデルの再読込を減らし、RECYCLE_EVERY区間ごとに作り直してWASMメモリを解放
//  4) 処理中は画面スリープ防止(Wake Lock)。iOSはバックグラウンド化/消灯でタブが破棄されやすい
//  5) 再読込されても、同じ区間で3回未満の失敗なら自動で続きから再開（無限ループ防止つき）
const VERSION = "2.04";
const RATE = 44100, CORE_SECONDS = 8, CONTEXT_SECONDS = 1.9, MAX_RETRY = 2, RECYCLE_EVERY = 6;
const MAX_AUTO_TRIES = 6;          // 同じ区間で連続失敗してもここまでは自動再開
const WATCHDOG_MS = 120000;        // この時間、進捗が全く無ければ自動でページ更新
const MAX_AUTO_RELOADS = 3;        // 自動更新の連続上限（無限ループ防止）
const DB_NAME = "wing-stem-jobs-v3", DB_VERSION = 1;
const MODEL_CACHE_NAME = "wing-spleeter-accompaniment-cache-v1"; // worker.js と同じ名前
const KEEP_MODEL_CACHE = true;     // true: AIモデル(再ダウンロードが重い)は残す / false: モデルも削除
const CLEAN_KEY = "wing-autoclean";

const fileInput = document.getElementById("audioFile"), fileSub = document.getElementById("fileSub");
const runBtn = document.getElementById("runBtn"), statusEl = document.getElementById("status");
const resumeBtn = document.getElementById("resumeBtn"), clearBtn = document.getElementById("clearJobBtn");
const dlBtn = document.getElementById("dl-accompaniment"), cleanBtn = document.getElementById("autoSaveToggle");
let selectedFile = null, worker = null, workerUses = 0, running = false, latestDone = null, doneFile = null;
let wakeLock = null, lastProgress = Date.now();
const say = s => { statusEl.textContent = s; lastProgress = Date.now(); };

/* ---------- 異常終了の検知・固まり検知（自動更新） ---------- */
const FLAG = "wing-running", RELOADS = "wing-reloads";
const store = {
  get: k => { try { return localStorage.getItem(k); } catch (_) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) {} },
  del: k => { try { localStorage.removeItem(k); } catch (_) {} }
};
let recycleEvery = RECYCLE_EVERY;
const crashedBefore = !!store.get(FLAG);        // 実行中フラグが残っている＝前回は異常終了
if (crashedBefore) recycleEvery = 1;            // 安全モード：毎区間ワーカーを作り直す
function watchdogReload() {
  const n = +(store.get(RELOADS) || 0);
  if (n >= MAX_AUTO_RELOADS) { say("応答が止まりました。ブラウザの更新ボタンを押してください。"); return; }
  store.set(RELOADS, String(n + 1));
  location.reload();
}
setInterval(() => {
  if (!running) return;
  store.set(FLAG, String(Date.now()));
  if (Date.now() - lastProgress > WATCHDOG_MS) watchdogReload();
}, 5000);
const pause = ms => new Promise(r => setTimeout(r, ms));

/* ---------- 画面スリープ防止 ---------- */
async function lockScreen() {
  try {
    if (navigator.wakeLock && !wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => { wakeLock = null; });
    }
  } catch (_) { wakeLock = null; }
}
function unlockScreen() { try { wakeLock?.release(); } catch (_) {} wakeLock = null; }
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && running) lockScreen();
});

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

/* ---------- Worker（使い回し＋定期的に作り直し） ---------- */
function killWorker() { if (worker) { try { worker.terminate(); } catch (_) {} worker = null; } workerUses = 0; }
function infer(left, right, label) {
  return new Promise((resolve, reject) => {
    if (worker && workerUses >= recycleEvery) killWorker();   // WASMメモリを定期的に完全解放
    if (!worker) worker = new Worker(`worker.js?v=${VERSION}`, { type: "module" });
    workerUses++;
    worker.onmessage = e => {
      const d = e.data || {};
      if (d.type === "progress") say(`${label}：${d.message}`);
      else if (d.type === "done") resolve(d.accompaniment);
      else if (d.type === "error") { killWorker(); reject(new Error(d.message || "Worker error")); }
    };
    worker.onerror = e => { killWorker(); reject(new Error(e.message || "Worker停止")); };
    worker.postMessage({ sampleRate: RATE, left, right }, [left.buffer, right.buffer]);
  });
}

/* ---------- PCM helpers ---------- */
const toI16 = v => { v = v > 1 ? 1 : v < -1 ? -1 : v; return v < 0 ? v * 32768 : v * 32767; };
function pcm16(left, right, from, to) {
  const n = Math.max(0, to - from), out = new Int16Array(n * 2);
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

/* ---------- デコード（1回だけ）→ 区間ごとにリサンプルして保存 ---------- */
// 元のサンプルレートの小区間だけを44.1kHzへ変換（全体コピーを作らない）
async function resampleSlice(L, R, sr, from, to, outLen) {
  const n = to - from;
  const ctx = new OfflineAudioContext(2, outLen, RATE);
  const ab = ctx.createBuffer(2, n, sr);
  ab.copyToChannel(L.subarray(from, to), 0);
  ab.copyToChannel(R.subarray(from, to), 1);
  const src = ctx.createBufferSource();
  src.buffer = ab; src.connect(ctx.destination); src.start();
  const r = await ctx.startRendering();
  return [r.getChannelData(0), r.getChannelData(1)];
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

  const sr = buf.sampleRate, total = buf.length;
  const coreN = Math.round(CORE_SECONDS * sr), cxN = Math.round(CONTEXT_SECONDS * sr);
  const coreOut = CORE_SECONDS * RATE;                       // 出力側の1区間の長さ（固定）
  const totalOut = Math.round(total * RATE / sr);
  const L = buf.getChannelData(0), R = buf.numberOfChannels > 1 ? buf.getChannelData(1) : L;
  job.totalParts = Math.ceil(total / coreN);
  job.duration = buf.duration;

  for (let i = 0; i < job.totalParts; i++) {
    const cs = i * coreN, ce = Math.min(total, cs + coreN);
    const is = Math.max(0, cs - cxN), ie = Math.min(total, ce + cxN);
    const outLen = sr === RATE ? ie - is : Math.max(1, Math.round((ie - is) * RATE / sr));
    const off = sr === RATE ? cs - is : Math.round((cs - is) * RATE / sr);   // 区間内での本体開始位置
    const len = Math.min(coreOut, totalOut - i * coreOut);                   // 本体の長さ
    let sl, sr2;
    if (sr === RATE) { sl = L.subarray(is, ie); sr2 = R.subarray(is, ie); }
    else [sl, sr2] = await resampleSlice(L, R, sr, is, ie, outLen);
    const n = sl.length;
    const seg = new Int16Array(n * 2);                        // [左 n個 | 右 n個]
    for (let k = 0; k < n; k++) { seg[k] = toI16(sl[k]); seg[n + k] = toI16(sr2[k]); }
    await putSrc(job.id, i, { n, off, len, buffer: seg.buffer });
    say(`下準備：区間を保存中 ${i + 1}/${job.totalParts}`);
    await pause(0);
  }
  buf = null;                                                // 巨大なAudioBufferをここで解放
  job.file = null;                                           // 元ファイルはもう不要（容量節約）
  job.state = "ready"; job.completedParts = 0; job.tries = 0; job.inflight = -1;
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
  store.set(FLAG, String(Date.now())); lastProgress = Date.now();
  await lockScreen();
  try {
    if (job.state !== "ready" && job.state !== "processing") await prepare(job);
    job.state = "processing"; await putJob(job);

    for (let i = job.completedParts; i < job.totalParts; i++) {
      const s = await getSrc(job.id, i);
      if (!s?.buffer) throw Error(`区間 ${i + 1} の保存データがありません`);
      const n = s.n, label = `ブロック ${i + 1}/${job.totalParts}`;

      // クラッシュ検知用：この区間を何回始めたかを保存（再読込で落ちた場合に数えられる）
      job.tries = job.inflight === i ? (job.tries || 0) + 1 : 1;
      job.inflight = i; await putJob(job);

      let out = null, lastErr = null;
      for (let t = 0; t <= MAX_RETRY && !out; t++) {
        try {
          const { l, r } = floatsFrom(s.buffer, n);   // infer()が転送で消費するので毎回作り直す
          say(`音声分離 ${label}${t ? `（再試行 ${t}）` : ""}...`);
          out = await infer(l, r, label);
        } catch (e) { lastErr = e; killWorker(); await pause(800); }
      }
      if (!out) throw lastErr || Error("推論に失敗しました");

      const buf = pcm16(out.left, out.right, s.off, Math.min(s.off + s.len, n));
      out.left = null; out.right = null;
      await putPart(job.id, i, buf);
      await delSrc(job.id, i);
      store.set(RELOADS, "0");
      job.completedParts = i + 1; job.tries = 0; job.inflight = -1; job.updatedAt = Date.now();
      await putJob(job);
      say(`自動保存済み ${job.completedParts}/${job.totalParts}`);
      await pause(100);
    }
    killWorker();
    job.state = "complete"; await putJob(job);
    latestDone = job; doneFile = await buildWavFile(job);
    dlBtn.disabled = false;
    say("完了：下の「SAVE WAV」ボタンを押して保存してください。");
  } catch (e) {
    killWorker();
    say(`中断：${e.message}。「RESUME SAVED JOB」で続きから再開できます。`);
  } finally {
    running = false; unlockScreen(); store.del(FLAG);
    resumeBtn.disabled = false; runBtn.disabled = !selectedFile;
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
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
// 戻り値: "shared"(共有シートで完了) / "downloaded"(通常ダウンロード) / "cancelled"(キャンセル)
async function saveFile(file) {
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file] }); return "shared"; }
    catch (e) { if (e.name === "AbortError") return "cancelled"; }
  }
  const url = URL.createObjectURL(file), a = document.createElement("a");
  a.href = url; a.download = file.name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return "downloaded";
}

/* ---------- 全データ消去 → 新規画面（再読込でJSメモリも完全に解放） ---------- */
let autoClean = store.get(CLEAN_KEY) !== "0";                 // 既定はON
function paintClean() {
  cleanBtn.textContent = autoClean ? "ON" : "OFF";
  cleanBtn.className = "auto-save-btn " + (autoClean ? "is-on" : "is-off");
  cleanBtn.setAttribute("aria-pressed", String(autoClean));
}
async function wipeAll() {
  if (running) return;
  say("端末内のデータを削除しています...");
  killWorker(); unlockScreen();
  try { for (const j of await getJobs()) await eraseJob(j.id); } catch (_) {}
  // DBそのものも削除（旧版DBも含む）
  await Promise.all(["wing-stem-jobs-v2", DB_NAME].map(n => new Promise(res => {
    try { const q = indexedDB.deleteDatabase(n); q.onsuccess = q.onerror = q.onblocked = () => res(); setTimeout(res, 2000); }
    catch (_) { res(); }
  })));
  try {                                                         // Cache Storage（AIモデルは設定により残す）
    if (window.caches) for (const k of await caches.keys()) if (!KEEP_MODEL_CACHE || k !== MODEL_CACHE_NAME) await caches.delete(k);
  } catch (_) {}
  store.del(FLAG); store.del(RELOADS);                          // AUTO CLEAN設定(CLEAN_KEY)は残す
  try { sessionStorage.clear(); } catch (_) {}
  selectedFile = null; latestDone = null; doneFile = null; fileInput.value = "";
  say("削除しました。新規画面に戻ります...");
  await pause(400);
  location.reload();
}
async function purgeCompleted() {                              // 新規処理の前に、前回の完了データを掃除
  for (const j of await getJobs()) if (j.state === "complete") await eraseJob(j.id);
  latestDone = null; doneFile = null; dlBtn.disabled = true;
}
async function afterSave(result) {
  if (result === "cancelled") { say("保存をキャンセルしました。データは残っています（もう一度「SAVE WAV」で保存できます）。"); return; }
  if (!autoClean) { say(result === "shared" ? "共有メニューから保存しました。" : "WAVを書き出しました。ダウンロード一覧を確認してください。"); return; }
  if (result === "shared") {
    say("保存を確認しました。まもなく全データを削除して新規画面に戻ります...");
    await pause(1000);
  } else if (isIOS) {
    // iOSの通常ダウンロードは完了を検知できず、再読込すると中断されるため、本人の確認を待つ
    await pause(1500);
    if (!confirm("保存できましたか？\nOKで端末内のデータをすべて削除して新規画面に戻ります。\n（キャンセルするとデータは残ります）")) {
      say("データを残しました。保存できたら「DELETE SAVED JOB」で削除できます。"); return;
    }
  } else {
    for (let c = 8; c > 0; c--) { say(`WAVを書き出しました。${c}秒後に全データを削除して新規画面に戻ります...`); await pause(1000); }
  }
  await wipeAll();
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
    state: "init", createdAt: Date.now(), tries: 0, inflight: -1
  };
  try { await purgeCompleted(); await putJob(job); say("元音源を端末内に保存しました。"); await runJob(job); }
  catch (e) { say(`開始エラー：${e.message}`); runBtn.disabled = false; }
}
async function resume() {
  if (running) return;
  const job = await pendingJob();
  if (!job) { say("再開できる保存済み処理はありません。"); return; }
  job.tries = 0;                                 // 手動再開は失敗カウントをリセット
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
let saving = false;
dlBtn.addEventListener("click", async () => {
  if (saving || running) return;
  saving = true;
  try {
    if (!doneFile && latestDone) doneFile = await buildWavFile(latestDone);
    if (!doneFile) return;
    await afterSave(await saveFile(doneFile));
  } catch (e) { say(`保存エラー：${e.message}`); }
  finally { saving = false; dlBtn.disabled = !latestDone; }
});
clearBtn.addEventListener("click", async () => {
  if (running) { say("処理中は削除できません。完了または中断後に押してください。"); return; }
  if (!confirm("保存済み音源と途中データをすべて削除して、新規画面に戻しますか？")) return;
  await wipeAll();
});
cleanBtn.addEventListener("click", () => { autoClean = !autoClean; store.set(CLEAN_KEY, autoClean ? "1" : "0"); paintClean(); });
paintClean();

/* ---------- 起動 ---------- */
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
      const canAuto = pend.state === "processing" && (pend.tries || 0) < MAX_AUTO_TRIES && pend.totalParts > 0;
      if (canAuto) {
        for (let c = 3; c > 0; c--) {
          say(`${crashedBefore ? "異常終了を検出。安全モードで" : ""}${c}秒後に自動で続きから再開します（${pend.completedParts}/${pend.totalParts}）`);
          await pause(1000);
        }
        runJob(pend);
      } else {
        say(`前回の処理を検出（${pend.completedParts}/${pend.totalParts}）。「RESUME SAVED JOB」を押すと続きから再開します。`);
      }
    } else if (done) {
      say("前回の処理は完了済みです。「SAVE WAV」で保存できます。");
    } else {
      say(`READY：MP3 / WAVを選択してください（Ver.${VERSION}）。`);
    }
  } catch (e) { say(`初期化エラー：${e.message}`); }
})();
