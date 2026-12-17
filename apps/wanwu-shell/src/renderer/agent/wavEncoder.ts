/**
 * Pure-TS audio resampling and 16kHz mono 16-bit PCM WAV encoder.
 * Produces universal uncompressed WAV accepted by Whisper, Azure OpenAI, FunASR, SenseVoice, etc.
 */

export const TARGET_SAMPLE_RATE = 16_000;

/** Linear downsampling from source sample rate (e.g. 48000Hz) to target rate (16000Hz). */
export function resampleMono(samples: Float32Array, sourceRate: number, targetRate = TARGET_SAMPLE_RATE): Float32Array {
  if (!samples.length || sourceRate <= 0 || targetRate <= 0) return new Float32Array(0);
  if (sourceRate === targetRate) return samples;
  const ratio = sourceRate / targetRate;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] ?? 0;
    const s1 = samples[Math.min(idx + 1, samples.length - 1)] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

/** Merge multi-channel PCM arrays into mono by averaging channels. */
export function mixToMono(channels: ReadonlyArray<Float32Array>): Float32Array {
  if (!channels.length) return new Float32Array(0);
  if (channels.length === 1) return channels[0]!;
  const len = channels[0]!.length;
  const out = new Float32Array(len);
  const scale = 1 / channels.length;
  for (let i = 0; i < len; i += 1) {
    let sum = 0;
    for (let c = 0; c < channels.length; c += 1) {
      sum += channels[c]![i] ?? 0;
    }
    out[i] = sum * scale;
  }
  return out;
}

/** Encode mono Float32 PCM [-1, 1] samples into a standard RIFF WAVE (16-bit PCM) Uint8Array. */
export function encodePcmWav(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samples.length * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(offset, int16, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

/** Convert Uint8Array to base64 safely in browser or Node without call-stack overflow. */
export function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    parts.push(String.fromCharCode(...sub));
  }
  return btoa(parts.join(""));
}

/** Compute normalized RMS loudness [0, 1] from Float32 samples (to skip silent recordings). */
export function computeRms(samples: Float32Array): number {
  if (!samples.length) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i]!;
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}
