// WING STEM SEPARATOR Ver.2.04 - 区間ごとに呼ばれ、AIセッションは使い回す（メインスレッド側で定期的にWorkerごと作り直す）
import * as ort from "https://cdn.jsdelivr.net/npm/onnxruntime-web/dist/ort.min.mjs";

// iOS Safari でのクラッシュ・WASMメモリ膨張を抑える設定
ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.simd = false;

const ACCOMPANIMENT_MODEL_URL =
  "https://huggingface.co/csukuangfj/sherpa-onnx-spleeter-2stems/resolve/main/accompaniment.onnx?download=true";

const MODEL_CACHE_NAME = "wing-spleeter-accompaniment-cache-v1";

// Spleeter 44.1kHz 標準 STFT パラメータ
const N_FFT = 4096;
const HOP_LENGTH = 1024;
const FREQ_BINS = N_FFT / 2 + 1; // 2049

// モデル入力 x の仕様: [channels, splits, frames=512, bins=1024]
const MODEL_FRAMES = 512;
const MODEL_BINS = 1024;
const BLOCK_SAMPLES = MODEL_FRAMES * HOP_LENGTH; // 524,288 サンプル (約11.89秒)

// ブロック繋ぎ目の「ブツッ」というノイズを減らすクロスフェード長（32フレーム ≒ 約0.74秒）
const CROSSFADE_SAMPLES = 32 * HOP_LENGTH; // 32,768 サンプル
const STEP_SAMPLES = Math.max(HOP_LENGTH * 16, BLOCK_SAMPLES - CROSSFADE_SAMPLES);

function createPeriodicHannWindow(length) {
  const win = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    win[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / length));
  }
  return win;
}

const HANN_WINDOW = createPeriodicHannWindow(N_FFT);

async function loadAccompanimentModelBytes() {
  const cacheSupported = typeof caches !== "undefined";

  if (cacheSupported) {
    const cache = await caches.open(MODEL_CACHE_NAME);
    const cachedResponse = await cache.match(ACCOMPANIMENT_MODEL_URL);
    if (cachedResponse && cachedResponse.ok) {
      postMessage({
        type: "progress",
        message: "キャッシュから伴奏モデルを読込中...",
      });
      const buf = await cachedResponse.arrayBuffer();
      return new Uint8Array(buf);
    }

    postMessage({
      type: "progress",
      message: "伴奏モデルを初回ダウンロード＆保存中...",
    });

    const response = await fetch(ACCOMPANIMENT_MODEL_URL);
    if (!response.ok) {
      throw new Error(`伴奏モデルの取得に失敗しました (HTTP ${response.status})`);
    }

    await cache.put(ACCOMPANIMENT_MODEL_URL, response.clone());
    const buf = await response.arrayBuffer();
    return new Uint8Array(buf);
  }

  postMessage({
    type: "progress",
    message: "伴奏モデルをダウンロード中...",
  });

  const response = await fetch(ACCOMPANIMENT_MODEL_URL);
  if (!response.ok) {
    throw new Error(`伴奏モデルの取得に失敗しました (HTTP ${response.status})`);
  }
  const buf = await response.arrayBuffer();
  return new Uint8Array(buf);
}

async function createSessionFromBytes(modelBytes) {
  return await ort.InferenceSession.create(modelBytes, {
    executionProviders: ["wasm"],
    enableMemPattern: false,
    enableCpuMemArena: false,
    graphOptimizationLevel: "basic",
  });
}

async function releaseSession(session) {
  if (!session) return;
  try {
    if (typeof session.release === "function") {
      await session.release();
    }
  } catch (_) {}
}

function fftInPlace(re, im, dir) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) {
      j ^= bit;
    }
    j ^= bit;
    if (i < j) {
      const tmpR = re[i];
      re[i] = re[j];
      re[j] = tmpR;
      const tmpI = im[i];
      im[i] = im[j];
      im[j] = tmpI;
    }
  }

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (dir * -2 * Math.PI) / len;
    const wLenR = Math.cos(ang);
    const wLenI = Math.sin(ang);

    for (let i = 0; i < n; i += len) {
      let wR = 1;
      let wI = 0;
      for (let k = 0; k < half; k++) {
        const uR = re[i + k];
        const uI = im[i + k];
        const vR = re[i + k + half] * wR - im[i + k + half] * wI;
        const vI = re[i + k + half] * wI + im[i + k + half] * wR;

        re[i + k] = uR + vR;
        im[i + k] = uI + vI;
        re[i + k + half] = uR - vR;
        im[i + k + half] = uI - vI;

        const nextWR = wR * wLenR - wI * wLenI;
        wI = wR * wLenI + wI * wLenR;
        wR = nextWR;
      }
    }
  }

  if (dir === -1) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

function computeStft(samples) {
  const numFrames = Math.max(1, Math.floor((samples.length - N_FFT) / HOP_LENGTH) + 1);
  const reOut = new Float32Array(numFrames * FREQ_BINS);
  const imOut = new Float32Array(numFrames * FREQ_BINS);

  const frameRe = new Float32Array(N_FFT);
  const frameIm = new Float32Array(N_FFT);

  for (let f = 0; f < numFrames; f++) {
    const start = f * HOP_LENGTH;
    for (let i = 0; i < N_FFT; i++) {
      const idx = start + i;
      const val = idx < samples.length ? samples[idx] : 0;
      frameRe[i] = val * HANN_WINDOW[i];
      frameIm[i] = 0;
    }

    fftInPlace(frameRe, frameIm, 1);

    const base = f * FREQ_BINS;
    for (let b = 0; b < FREQ_BINS; b++) {
      reOut[base + b] = frameRe[b];
      imOut[base + b] = frameIm[b];
    }
  }

  return { numFrames, re: reOut, im: imOut };
}

function computeIstft(reSpec, imSpec, numFrames, outputLength) {
  const out = new Float32Array(outputLength);
  const norm = new Float32Array(outputLength);
  const frameRe = new Float32Array(N_FFT);
  const frameIm = new Float32Array(N_FFT);

  for (let f = 0; f < numFrames; f++) {
    const base = f * FREQ_BINS;

    frameRe[0] = reSpec[base];
    frameIm[0] = 0;
    frameRe[N_FFT / 2] = reSpec[base + N_FFT / 2];
    frameIm[N_FFT / 2] = 0;

    for (let b = 1; b < N_FFT / 2; b++) {
      const r = reSpec[base + b];
      const im = imSpec[base + b];
      frameRe[b] = r;
      frameIm[b] = im;
      frameRe[N_FFT - b] = r;
      frameIm[N_FFT - b] = -im;
    }

    fftInPlace(frameRe, frameIm, -1);

    const start = f * HOP_LENGTH;
    for (let i = 0; i < N_FFT; i++) {
      const idx = start + i;
      if (idx < outputLength) {
        const w = HANN_WINDOW[i];
        out[idx] += frameRe[i] * w;
        norm[idx] += w * w;
      }
    }
  }

  for (let i = 0; i < outputLength; i++) {
    if (norm[i] > 1e-8) {
      out[i] /= norm[i];
    }
  }

  return out;
}

function buildFixed512Tensor(session, leftStft, rightStft) {
  const inputName = session.inputNames[0];
  const meta = session.inputMetadata?.[inputName];
  const dims = meta?.dimensions || [];

  const chDim = typeof dims[0] === "number" && dims[0] > 0 ? dims[0] : 2;
  const numSplits = typeof dims[1] === "number" && dims[1] > 0 ? dims[1] : 1;
  const targetFrames =
    typeof dims[2] === "number" && dims[2] > 0 ? dims[2] : MODEL_FRAMES;
  const freqBins =
    typeof dims[3] === "number" && dims[3] > 0 ? dims[3] : MODEL_BINS;

  const totalFrames = leftStft.numFrames;
  const data = new Float32Array(chDim * numSplits * targetFrames * freqBins);

  for (let c = 0; c < chDim; c++) {
    const srcRe = c === 0 ? leftStft.re : rightStft.re;
    const srcIm = c === 0 ? leftStft.im : rightStft.im;

    for (let sp = 0; sp < numSplits; sp++) {
      const copyFrames = Math.min(targetFrames, Math.max(0, totalFrames - sp * targetFrames));
      for (let t = 0; t < copyFrames; t++) {
        const frameIdx = sp * targetFrames + t;
        const dstOffset = ((c * numSplits + sp) * targetFrames + t) * freqBins;
        const srcOffset = frameIdx * FREQ_BINS;
        const copyBins = Math.min(freqBins, FREQ_BINS);
        for (let b = 0; b < copyBins; b++) {
          const r = srcRe[srcOffset + b];
          const im = srcIm[srcOffset + b];
          data[dstOffset + b] = Math.hypot(r, im);
        }
      }
    }
  }

  return {
    tensor: new ort.Tensor("float32", data, [chDim, numSplits, targetFrames, freqBins]),
    numSplits,
    targetFrames,
    freqBins,
  };
}

function reconChannelFixed512(stftObj, chIdx, outTensor, specInfo, outputLength) {
  const { numSplits, targetFrames, freqBins } = specInfo;
  const dims = outTensor.dims || [];
  const chCountInOut = dims.length >= 1 && dims[0] >= 2 ? 2 : 1;
  const outData = outTensor.data;
  const totalFrames = stftObj.numFrames;

  const mRe = new Float32Array(stftObj.re.length);
  const mIm = new Float32Array(stftObj.im.length);

  for (let f = 0; f < totalFrames; f++) {
    const sp = Math.floor(f / targetFrames);
    const t = f % targetFrames;
    const base = f * FREQ_BINS;

    for (let b = 0; b < FREQ_BINS; b++) {
      const r = stftObj.re[base + b];
      const im = stftObj.im[base + b];
      const origMag = Math.hypot(r, im);

      let gain = 1.0;
      if (sp < numSplits && b < freqBins) {
        const actualCh = chCountInOut >= 2 ? chIdx : 0;
        const outIdx = ((actualCh * numSplits + sp) * targetFrames + t) * freqBins + b;
        const predVal = outData[outIdx];
        if (typeof predVal === "number" && Number.isFinite(predVal)) {
          gain = origMag > 1e-6 ? Math.max(0, Math.min(2.0, predVal / origMag)) : 0;
        }
      }

      mRe[base + b] = r * gain;
      mIm[base + b] = im * gain;
    }
  }

  return computeIstft(mRe, mIm, totalFrames, outputLength);
}

function writeBlockWithCrossfade(dstLeft, dstRight, outL, outR, start, totalLength, blockIdx, totalBlocks) {
  const len = Math.min(outL.length, outR.length);
  const hasPrevBlock = blockIdx > 0;
  const hasNextBlock = blockIdx < totalBlocks - 1;
  const fadeLen = Math.min(CROSSFADE_SAMPLES, Math.floor(len / 3));

  for (let i = 0; i < len; i++) {
    const outIdx = start + i;
    if (outIdx >= totalLength) break;

    let sampleL = outL[i];
    let sampleR = outR[i];

    if (hasPrevBlock && fadeLen > 0 && i < fadeLen) {
      const t = i / fadeLen;
      const wIn = 0.5 * (1 - Math.cos(Math.PI * t));
      const wPrev = 1 - wIn;
      sampleL = dstLeft[outIdx] * wPrev + sampleL * wIn;
      sampleR = dstRight[outIdx] * wPrev + sampleR * wIn;
    }

    if (hasNextBlock && fadeLen > 0 && i >= len - fadeLen) {
      const t = (i - (len - fadeLen)) / fadeLen;
      const wOut = 0.5 * (1 + Math.cos(Math.PI * t));
      dstLeft[outIdx] = sampleL * wOut;
      dstRight[outIdx] = sampleR * wOut;
    } else {
      dstLeft[outIdx] = sampleL;
      dstRight[outIdx] = sampleR;
    }
  }
}

function clampBuffer(buf) {
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] > 1) buf[i] = 1;
    else if (buf[i] < -1) buf[i] = -1;
  }
}

let sharedSession = null;
async function getSession() {
  if (sharedSession) return sharedSession;
  let modelBytes = await loadAccompanimentModelBytes();
  postMessage({ type: "progress", message: "AIセッションを初期化中..." });
  sharedSession = await createSessionFromBytes(modelBytes);
  modelBytes = null; // 生成直後にJSヒープ側の元バイト配列を破棄し、二重保持を防ぐ
  return sharedSession;
}

function yieldForGC(ms = 80) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

self.onmessage = async (e) => {
  try {
    const { sampleRate, left, right } = e.data;
    const totalLength = left.length;

    const dstLeft = new Float32Array(totalLength);
    const dstRight = new Float32Array(totalLength);

    const session = await getSession();

    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];

    const totalBlocks = Math.max(1, Math.ceil(totalLength / STEP_SAMPLES));

    for (let blockIdx = 0; blockIdx < totalBlocks; blockIdx++) {
      const start = blockIdx * STEP_SAMPLES;
      if (start >= totalLength) break;

      const end = Math.min(totalLength, start + BLOCK_SAMPLES);
      const pct = Math.round(((blockIdx + 1) / totalBlocks) * 100);

      postMessage({
        type: "progress",
        message: `伴奏を抽出中... ${pct}% (${blockIdx + 1}/${totalBlocks})`,
      });

      const leftSlice = left.subarray(start, end);
      const rightSlice = right.subarray(start, end);

      let leftStft = computeStft(leftSlice);
      let rightStft = computeStft(rightSlice);

      let built = buildFixed512Tensor(session, leftStft, rightStft);
      let results = await session.run({ [inputName]: built.tensor });
      const outTensor = results[outputName];

      if (!outTensor) {
        built.tensor.dispose();
        throw new Error(`出力 "${outputName}" が取得できませんでした。`);
      }

      let outL = reconChannelFixed512(leftStft, 0, outTensor, built, leftSlice.length);
      let outR = reconChannelFixed512(rightStft, 1, outTensor, built, rightSlice.length);

      built.tensor.dispose();
      outTensor.dispose();
      built = null;
      results = null;
      leftStft = null;
      rightStft = null;

      writeBlockWithCrossfade(
        dstLeft,
        dstRight,
        outL,
        outR,
        start,
        totalLength,
        blockIdx,
        totalBlocks
      );

      outL = null;
      outR = null;

      if (blockIdx < totalBlocks - 1) {
        await yieldForGC(75);
      }
    }

    clampBuffer(dstLeft);
    clampBuffer(dstRight);

    postMessage({
      type: "progress",
      message: "伴奏データを転送中...",
    });

    postMessage(
      {
        type: "done",
        sampleRate,
        accompaniment: {
          left: dstLeft,
          right: dstRight,
        },
      },
      [dstLeft.buffer, dstRight.buffer]
    );
  } catch (err) {
    await releaseSession(sharedSession);
    sharedSession = null;
    postMessage({
      type: "error",
      message: err?.message || String(err),
    });
  }
};
