const APP_VERSION = "Ver.1.14";
const TARGET_SAMPLE_RATE = 44100;

// iOSのメモリピークを抑える軽量出力設定
const OUTPUT_SAMPLE_RATE = 44100;
const OUTPUT_CHANNELS = 2;

// 自動前後半分割のしきい値（秒）
// iOSは60秒以上、PC/Androidは150秒以上で自動的に前後半分割＋Workerリフレッシュを行う
const SPLIT_THRESHOLD_SEC_IOS = 60;
const SPLIT_THRESHOLD_SEC_OTHER = 150;

// 前後半の継ぎ目クロスフェード長（サンプル数 @ 44100Hz = 約1.5秒）
const SPLIT_OVERLAP_SAMPLES = 65536;

// 1段階目のダウンロード処理開始時に不要なバックグラウンド／ページ参照を解放
const RELEASE_BACKGROUND_ON_DOWNLOAD = true;

const fileInput = document.getElementById("audioFile");
const fileSub = document.getElementById("fileSub");
const runBtn = document.getElementById("runBtn");
const statusEl = document.getElementById("status");
const dlBtn = document.getElementById("dl-accompaniment");
const autoSaveToggle = document.getElementById("autoSaveToggle");

let selectedFile = null;
let currentAudioBlob = null;
let currentBlobUrl = null;
let currentFileName = "accompaniment.wav";
let worker = null;
let autoSaveEnabled = true;

function updateAutoSaveUi() {
  if (!autoSaveToggle) return;
  autoSaveToggle.textContent = autoSaveEnabled ? "ON" : "OFF";
  autoSaveToggle.setAttribute("aria-pressed", String(autoSaveEnabled));
  autoSaveToggle.classList.toggle("is-on", autoSaveEnabled);
  autoSaveToggle.classList.toggle("is-off", !autoSaveEnabled);
}

if (autoSaveToggle) {
  updateAutoSaveUi();
  autoSaveToggle.addEventListener("click", () => {
    autoSaveEnabled = !autoSaveEnabled;
    updateAutoSaveUi();
    statusEl.textContent = autoSaveEnabled
      ? "自動保存を ON にしました（抽出完了時に保存を試行します）。"
      : "自動保存を OFF にしました（完了後に「音声 保存」を押してください）。";
  });
}

function isIosDevice() {
  const ua = navigator.userAgent || "";
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isAllowedAudio(file) {
  if (!file) return false;
  const nameOk = /\.(mp3|wav)$/i.test(file.name);
  const typeOk = [
    "audio/mpeg",
    "audio/mp3",
    "audio/wav",
    "audio/wave",
    "audio/x-wav",
  ].includes(file.type.toLowerCase());
  return nameOk || typeOk;
}

function clearGeneratedAudio({ keepUrlBriefly = false } = {}) {
  if (currentBlobUrl && !keepUrlBriefly) {
    try {
      URL.revokeObjectURL(currentBlobUrl);
    } catch (_) {}
  }
  currentBlobUrl = null;
  currentAudioBlob = null;
  if (dlBtn) {
    dlBtn.disabled = true;
  }
}

function terminateWorkerSafely() {
  if (worker) {
    try {
      worker.terminate();
    } catch (_) {}
    worker = null;
  }
}

function releaseBackgroundMemoryOnDownload(urlToKeepBriefly = null) {
  terminateWorkerSafely();
  selectedFile = null;
  currentAudioBlob = null;

  if (fileInput) {
    try {
      fileInput.value = "";
    } catch (_) {}
  }

  if (dlBtn) {
    dlBtn.disabled = true;
  }

  if (urlToKeepBriefly) {
    setTimeout(() => {
      try {
        URL.revokeObjectURL(urlToKeepBriefly);
      } catch (_) {}
      if (currentBlobUrl === urlToKeepBriefly) {
        currentBlobUrl = null;
      }
    }, 20000);
  } else if (currentBlobUrl) {
    const oldUrl = currentBlobUrl;
    currentBlobUrl = null;
    setTimeout(() => {
      try {
        URL.revokeObjectURL(oldUrl);
      } catch (_) {}
    }, 20000);
  }
}

function yieldTick(ms = 30) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function normalizeTo44100Stereo(decodedBuffer) {
  const numChannels = decodedBuffer.numberOfChannels;
  if (numChannels < 1) {
    throw new Error("有効な音声チャンネルが見つかりませんでした。");
  }

  const needsResample = decodedBuffer.sampleRate !== TARGET_SAMPLE_RATE;
  const needsChannelConvert = numChannels !== 2;

  if (!needsResample && !needsChannelConvert) {
    return decodedBuffer;
  }

  const targetLength = Math.ceil(decodedBuffer.duration * TARGET_SAMPLE_RATE);
  const offlineCtx = new OfflineAudioContext(2, targetLength, TARGET_SAMPLE_RATE);
  const inputForRender = offlineCtx.createBuffer(
    Math.min(numChannels, 2),
    decodedBuffer.length,
    decodedBuffer.sampleRate
  );

  if (numChannels === 1) {
    const mono = decodedBuffer.getChannelData(0);
    inputForRender.copyToChannel(mono, 0);
    inputForRender.copyToChannel(mono, 1);
  } else {
    inputForRender.copyToChannel(decodedBuffer.getChannelData(0), 0);
    inputForRender.copyToChannel(decodedBuffer.getChannelData(1), 1);
  }

  const source = offlineCtx.createBufferSource();
  source.buffer = inputForRender;
  source.connect(offlineCtx.destination);
  source.start(0);
  const rendered = await offlineCtx.startRendering();
  source.disconnect();
  return rendered;
}

/**
 * 処理済みFloat32配列を出力レート(22050Hz)のInt16Arrayへダウンサンプリング圧縮し、メモリを約1/8に削減する
 */
function compressPartToInt16(chL, chR, srcRate, dstRate, outChannels) {
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.floor(chL.length / ratio));

  if (outChannels === 1) {
    const outMono = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const srcPos = i * ratio;
      const idx0 = Math.floor(srcPos);
      const idx1 = Math.min(chL.length - 1, idx0 + 1);
      const frac = srcPos - idx0;

      const sL = chL[idx0] * (1 - frac) + chL[idx1] * frac;
      const sR = chR[idx0] * (1 - frac) + chR[idx1] * frac;
      const s = Math.max(-1, Math.min(1, 0.5 * (sL + sR)));
      outMono[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return { channels: [outMono], rate: dstRate };
  }

  const outL = new Int16Array(outLen);
  const outR = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(chL.length - 1, idx0 + 1);
    const frac = srcPos - idx0;

    const sL = Math.max(-1, Math.min(1, chL[idx0] * (1 - frac) + chL[idx1] * frac));
    const sR = Math.max(-1, Math.min(1, chR[idx0] * (1 - frac) + chR[idx1] * frac));
    outL[i] = sL < 0 ? sL * 0x8000 : sL * 0x7fff;
    outR[i] = sR < 0 ? sR * 0x8000 : sR * 0x7fff;
  }
  return { channels: [outL, outR], rate: dstRate };
}

/**
 * 前半と後半のInt16Arrayをオーバーラップ部分でクロスフェード結合する
 */
function mergeInt16PartsWithCrossfade(part1Channels, part2Channels, overlapOutSamples) {
  const numCh = part1Channels.length;
  const len1 = part1Channels[0].length;
  const len2 = part2Channels[0].length;
  const actualOverlap = Math.min(overlapOutSamples, Math.floor(len1 / 3), Math.floor(len2 / 3));
  const mergedLen = len1 + len2 - actualOverlap;

  const mergedChannels = [];
  for (let c = 0; c < numCh; c++) {
    const p1 = part1Channels[c];
    const p2 = part2Channels[c];
    const out = new Int16Array(mergedLen);

    // 前半の非重複部
    const nonOverlap1 = len1 - actualOverlap;
    out.set(p1.subarray(0, nonOverlap1), 0);

    // オーバーラップ部（コサインクロスフェード）
    for (let i = 0; i < actualOverlap; i++) {
      const t = actualOverlap > 1 ? i / (actualOverlap - 1) : 1;
      const wIn = 0.5 * (1 - Math.cos(Math.PI * t));
      const wPrev = 1 - wIn;
      const v = p1[nonOverlap1 + i] * wPrev + p2[i] * wIn;
      out[nonOverlap1 + i] = Math.max(-32768, Math.min(32767, Math.round(v)));
    }

    // 後半の非重複部
    out.set(p2.subarray(actualOverlap), len1);
    mergedChannels.push(out);
  }

  return mergedChannels;
}

/**
 * Workerを起動して1パート分（全体または前半・後半の片方）を推論する
 */
function runWorkerSeparationPart(leftChunk, rightChunk, sampleRate, partLabel = "") {
  return new Promise((resolve, reject) => {
    terminateWorkerSafely();
    worker = new Worker("worker.js?v=1.14", { type: "module" });

    worker.onmessage = (e) => {
      const { type, message, accompaniment } = e.data;
      if (type === "progress") {
        statusEl.textContent = partLabel ? `[${partLabel}] ${message}` : message;
      } else if (type === "done") {
        terminateWorkerSafely();
        resolve(accompaniment);
      } else if (type === "error") {
        terminateWorkerSafely();
        reject(new Error(message || "分離処理中にエラーが発生しました。"));
      }
    };

    worker.onerror = (err) => {
      terminateWorkerSafely();
      reject(new Error(err.message || "ワーカーで予期しないエラーが発生しました。"));
    };

    worker.postMessage(
      {
        sampleRate,
        left: leftChunk,
        right: rightChunk,
      },
      [leftChunk.buffer, rightChunk.buffer]
    );
  });
}

async function encodeInt16WavBlobChunked(int16Channels, sampleRate) {
  const numChannels = int16Channels.length;
  const length = int16Channels[0].length;
  const headerBuf = new ArrayBuffer(44);
  const headerView = new DataView(headerBuf);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      headerView.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, "RIFF");
  headerView.setUint32(4, 36 + length * numChannels * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  headerView.setUint32(16, 16, true);
  headerView.setUint16(20, 1, true); // PCM
  headerView.setUint16(22, numChannels, true);
  headerView.setUint32(24, sampleRate, true);
  headerView.setUint32(28, sampleRate * numChannels * 2, true);
  headerView.setUint16(32, numChannels * 2, true);
  headerView.setUint16(34, 16, true);
  writeStr(36, "data");
  headerView.setUint32(40, length * numChannels * 2, true);

  const parts = [headerBuf];
  const chunkSamples = Math.max(1, sampleRate * 4);

  for (let start = 0; start < length; start += chunkSamples) {
    const end = Math.min(length, start + chunkSamples);
    const segLen = end - start;

    if (numChannels === 1) {
      const slice = int16Channels[0].slice(start, end);
      parts.push(slice.buffer);
    } else {
      const segBuf = new Int16Array(segLen * numChannels);
      let idx = 0;
      for (let i = 0; i < segLen; i++) {
        for (let c = 0; c < numChannels; c++) {
          segBuf[idx++] = int16Channels[c][start + i];
        }
      }
      parts.push(segBuf.buffer);
    }
    await yieldTick(15);
  }

  return new Blob(parts, { type: "audio/wav" });
}

async function triggerDownloadOrShare({ isAuto = false } = {}) {
  if (!currentAudioBlob || currentAudioBlob.size <= 44) {
    statusEl.textContent = "保存できる音声データがありません。";
    return false;
  }

  if (isIosDevice() && typeof navigator.share === "function") {
    try {
      const wavFile = new File([currentAudioBlob], currentFileName, {
        type: "audio/wav",
      });
      if (typeof navigator.canShare !== "function" || navigator.canShare({ files: [wavFile] })) {
        if (RELEASE_BACKGROUND_ON_DOWNLOAD) {
          terminateWorkerSafely();
          selectedFile = null;
          if (fileInput) {
            try {
              fileInput.value = "";
            } catch (_) {}
          }
        }
        await navigator.share({
          files: [wavFile],
          title: currentFileName,
        });
        statusEl.textContent = `共有メニューを開きました: ${currentFileName}`;
        if (RELEASE_BACKGROUND_ON_DOWNLOAD) {
          clearGeneratedAudio();
        }
        return true;
      }
    } catch (shareErr) {
      if (shareErr?.name === "AbortError") {
        statusEl.textContent = "保存をキャンセルしました。「音声 保存」から再試行できます。";
        return false;
      }
      if (isAuto) {
        statusEl.textContent = "自動共有はブロックされました。「音声 保存」を押して保存してください。";
        return false;
      }
    }
  }

  try {
    const urlToUse = currentBlobUrl || URL.createObjectURL(currentAudioBlob);
    currentBlobUrl = urlToUse;

    const tempLink = document.createElement("a");
    tempLink.href = urlToUse;
    tempLink.download = currentFileName;
    tempLink.rel = "noopener";
    tempLink.style.display = "none";
    document.body.appendChild(tempLink);
    tempLink.click();
    document.body.removeChild(tempLink);

    statusEl.textContent = isAuto
      ? `ダウンロード要求を送信しました: ${currentFileName}（ポップアップの「ダウンロード」を押してください）`
      : `ダウンロード要求を送信しました: ${currentFileName}`;

    if (RELEASE_BACKGROUND_ON_DOWNLOAD) {
      releaseBackgroundMemoryOnDownload(urlToUse);
    }

    return true;
  } catch (err) {
    statusEl.textContent = isAuto
      ? "自動保存がブロックされました。「音声 保存」を押して保存してください。"
      : `ダウンロードエラー: ${err.message}`;
    return false;
  }
}

fileInput.addEventListener("change", (e) => {
  const file = e.target.files?.[0];
  clearGeneratedAudio();

  if (!isAllowedAudio(file)) {
    selectedFile = null;
    runBtn.disabled = true;
    fileSub.textContent = "対応形式: MP3 / WAV (自動分割・省メモリ対応)";
    statusEl.textContent = "エラー: MP3 または WAVファイルのみ対応しています。";
    return;
  }

  selectedFile = file;
  const baseName = file.name.replace(/\.[^.]+$/, "") || "accompaniment";
  currentFileName = `${baseName}_accompaniment.wav`;

  runBtn.disabled = false;
  const mb = (file.size / 1024 / 1024).toFixed(2);
  fileSub.textContent = `${file.name} (${mb} MB)`;
  statusEl.textContent = `選択完了: ${file.name} (${APP_VERSION}) - 「伴奏抽出を実行！」を押してください。`;
});

runBtn.addEventListener("click", async () => {
  if (!selectedFile) return;
  runBtn.disabled = true;
  clearGeneratedAudio();
  terminateWorkerSafely();
  statusEl.textContent = "ステップ1/3: 音声データを読み込み中...";

  try {
    let arrayBuffer = await selectedFile.arrayBuffer();
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    const audioCtx = new AudioContextClass();
    let audioBuffer;

    try {
      audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
    } finally {
      arrayBuffer = null; // 圧縮データ参照を即解放
      if (typeof audioCtx.close === "function") {
        await audioCtx.close().catch(() => {});
      }
    }

    const needsConvert =
      audioBuffer.sampleRate !== TARGET_SAMPLE_RATE ||
      audioBuffer.numberOfChannels !== 2;

    if (needsConvert) {
      statusEl.textContent = `ステップ1/3: 44100Hz・ステレオに変換中... (元: ${audioBuffer.sampleRate}Hz / ${audioBuffer.numberOfChannels}ch)`;
    }

    let normalizedBuffer = await normalizeTo44100Stereo(audioBuffer);
    audioBuffer = null; // 元バッファを解放

    const totalSamples = normalizedBuffer.length;
    const durationSec = totalSamples / TARGET_SAMPLE_RATE;
    const splitThreshold = isIosDevice() ? SPLIT_THRESHOLD_SEC_IOS : SPLIT_THRESHOLD_SEC_OTHER;
    const useTwoPartSplit = durationSec >= splitThreshold || selectedFile.size > 12 * 1024 * 1024;

    let finalInt16Channels = null;

    if (!useTwoPartSplit) {
      // 【通常モード】短尺曲は1パスで高速処理
      const left = new Float32Array(normalizedBuffer.getChannelData(0));
      const right = new Float32Array(normalizedBuffer.getChannelData(1));
      normalizedBuffer = null;

      statusEl.textContent = "ステップ2/3: モデル確認・伴奏抽出を開始中...";
      const acc = await runWorkerSeparationPart(left, right, TARGET_SAMPLE_RATE, "");

      statusEl.textContent = "ステップ3/3: 音声ファイルを生成中...";
      await yieldTick(30);

      const compressed = compressPartToInt16(
        acc.left,
        acc.right,
        TARGET_SAMPLE_RATE,
        OUTPUT_SAMPLE_RATE,
        OUTPUT_CHANNELS
      );
      acc.left = null;
      acc.right = null;
      finalInt16Channels = compressed.channels;
    } else {
      // 【ハイブリッド自動分割モード】長尺・大容量曲は前半・後半に自動分割してWASMメモリを強制リセット
      const midSample = Math.floor(totalSamples / 2);
      const overlapHalf = Math.floor(SPLIT_OVERLAP_SAMPLES / 2);
      const part1End = Math.min(totalSamples, midSample + overlapHalf);
      const part2Start = Math.max(0, midSample - overlapHalf);

      statusEl.textContent = `長尺音源 (${Math.round(durationSec)}秒) のため自動前後半分割モードで実行します...`;
      await yieldTick(80);

      // --- 前半パートの切り出しと推論 ---
      let leftPart1 = new Float32Array(normalizedBuffer.getChannelData(0).subarray(0, part1End));
      let rightPart1 = new Float32Array(normalizedBuffer.getChannelData(1).subarray(0, part1End));

      let acc1 = await runWorkerSeparationPart(leftPart1, rightPart1, TARGET_SAMPLE_RATE, "前半 1/2");
      leftPart1 = null;
      rightPart1 = null;

      statusEl.textContent = "前半完了！メモリを解放して後半の準備中...";
      const compressed1 = compressPartToInt16(
        acc1.left,
        acc1.right,
        TARGET_SAMPLE_RATE,
        OUTPUT_SAMPLE_RATE,
        OUTPUT_CHANNELS
      );
      acc1.left = null;
      acc1.right = null;
      acc1 = null;

      // OSのメモリ回収(GC)を待つためのクールダウン
      await yieldTick(350);

      // --- 後半パートの切り出しと推論 ---
      let leftPart2 = new Float32Array(normalizedBuffer.getChannelData(0).subarray(part2Start, totalSamples));
      let rightPart2 = new Float32Array(normalizedBuffer.getChannelData(1).subarray(part2Start, totalSamples));
      normalizedBuffer = null; // 元音源バッファをここで完全破棄

      let acc2 = await runWorkerSeparationPart(leftPart2, rightPart2, TARGET_SAMPLE_RATE, "後半 2/2");
      leftPart2 = null;
      rightPart2 = null;

      statusEl.textContent = "ステップ3/3: 前半と後半をシームレス結合中...";
      await yieldTick(40);

      const compressed2 = compressPartToInt16(
        acc2.left,
        acc2.right,
        TARGET_SAMPLE_RATE,
        OUTPUT_SAMPLE_RATE,
        OUTPUT_CHANNELS
      );
      acc2.left = null;
      acc2.right = null;
      acc2 = null;

      const actualOverlapSrcSamples = part1End - part2Start;
      const overlapOutSamples = Math.floor(actualOverlapSrcSamples / (TARGET_SAMPLE_RATE / OUTPUT_SAMPLE_RATE));

      finalInt16Channels = mergeInt16PartsWithCrossfade(
        compressed1.channels,
        compressed2.channels,
        overlapOutSamples
      );
      compressed1.channels = null;
      compressed2.channels = null;
    }

    statusEl.textContent = "ステップ3/3: 1つのWAVファイルに書き出し中...";
    await yieldTick(30);

    currentAudioBlob = await encodeInt16WavBlobChunked(finalInt16Channels, OUTPUT_SAMPLE_RATE);
    finalInt16Channels = null;

    if (dlBtn) {
      dlBtn.disabled = false;
    }

    if (autoSaveEnabled && dlBtn && !dlBtn.disabled) {
      await triggerDownloadOrShare({ isAuto: true });
    } else {
      statusEl.textContent = "完了! 「音声 保存」を押して保存してください。";
    }
  } catch (err) {
    terminateWorkerSafely();
    statusEl.textContent = `処理エラー: ${err.message}`;
  } finally {
    runBtn.disabled = false;
  }
});

dlBtn.addEventListener("click", async () => {
  await triggerDownloadOrShare({ isAuto: false });
});
