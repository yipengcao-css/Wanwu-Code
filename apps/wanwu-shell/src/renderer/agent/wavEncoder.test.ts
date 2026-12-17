import assert from "node:assert/strict";
import { computeRms, encodePcmWav, mixToMono, resampleMono, uint8ToBase64 } from "./wavEncoder.ts";

// Resample 48kHz -> 16kHz (3:1 ratio)
const src = new Float32Array(480);
for (let i = 0; i < src.length; i += 1) src[i] = Math.sin((2 * Math.PI * 440 * i) / 48000);
const down = resampleMono(src, 48000, 16000);
assert.equal(down.length, 160);

// Stereo -> Mono
const mono = mixToMono([new Float32Array([1, -1]), new Float32Array([0, 1])]);
assert.deepEqual(Array.from(mono), [0.5, 0]);

// WAV binary header integrity
const wav = encodePcmWav(down, 16000);
assert.equal(wav.byteLength, 44 + 160 * 2);
const view = new DataView(wav.buffer);
const tag = (off: number) =>
  String.fromCharCode(wav[off]!, wav[off + 1]!, wav[off + 2]!, wav[off + 3]!);
assert.equal(tag(0), "RIFF");
assert.equal(tag(8), "WAVE");
assert.equal(tag(12), "fmt ");
assert.equal(tag(36), "data");
assert.equal(view.getUint16(20, true), 1); // PCM
assert.equal(view.getUint16(22, true), 1); // mono
assert.equal(view.getUint32(24, true), 16000); // sampleRate
assert.equal(view.getUint16(34, true), 16); // bitsPerSample
assert.equal(view.getUint32(40, true), 320); // dataSize

// Base64 & RMS
const b64 = uint8ToBase64(wav.subarray(0, 4));
assert.equal(b64, btoa("RIFF"));
assert.ok(computeRms(down) > 0.5);
assert.equal(computeRms(new Float32Array(100)), 0);

console.log("wavEncoder tests passed");
