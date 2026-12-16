import assert from "node:assert/strict";
import { PIANO_ROOTS, PIANO_LAYERS, nearestRoot, layerFor } from "../src/sampler.ts";

// 根音：30 个，小三度一个，A0(21) 到 C8(108)
assert.equal(PIANO_ROOTS.length, 30);
assert.equal(PIANO_ROOTS[0].midi, 21);
assert.equal(PIANO_ROOTS[PIANO_ROOTS.length - 1].midi, 108);
for (let i = 1; i < PIANO_ROOTS.length; i++) {
  assert.equal(PIANO_ROOTS[i].midi - PIANO_ROOTS[i - 1].midi, 3, "小三度步进");
}

// 力度层：4 层，从 16 层里挑
assert.equal(PIANO_LAYERS.length, 4);
for (let i = 1; i < PIANO_LAYERS.length; i++) assert.ok(PIANO_LAYERS[i] > PIANO_LAYERS[i - 1], "层号升序");

// 根音本身不变速
for (const root of PIANO_ROOTS) {
  const { rate } = nearestRoot(root.midi);
  assert.ok(Math.abs(rate - 1) < 1e-9, `${root.name} 不变速`);
}

// 88 键全覆盖：小三度网格下，任何音高离根音都不超过 1 个半音
for (let pitch = 21; pitch <= 108; pitch++) {
  const { index, rate } = nearestRoot(pitch);
  const root = PIANO_ROOTS[index];
  assert.ok(Math.abs(root.midi - pitch) <= 1, `pitch ${pitch} 离根音 ${root.name} 太远`);
  assert.ok(rate > 0.94 && rate < 1.06, `pitch ${pitch} 变速比越界：${rate}`);
}

// 就近取根音
assert.equal(PIANO_ROOTS[nearestRoot(61).index].name, "C4"); // C#4 离 C4 最近
assert.equal(PIANO_ROOTS[nearestRoot(62).index].name, "D#4"); // D4 离 D#4 最近
assert.equal(PIANO_ROOTS[nearestRoot(66).index].name, "F#4"); // 正好是根音

// 越界音高夹到两端的根音
assert.equal(PIANO_ROOTS[nearestRoot(0).index].name, "A0");
assert.equal(PIANO_ROOTS[nearestRoot(127).index].name, "C8");

// 力度 → 层：单调不回头，层内位置在 0..1
let lastIndex = -1;
for (let v = 1; v <= 127; v++) {
  const { index, t } = layerFor(v);
  assert.ok(index >= lastIndex, `力度 ${v} 的层序回退`);
  assert.ok(t >= 0 && t <= 1);
  lastIndex = index;
}
assert.equal(layerFor(1).index, 0);
assert.equal(layerFor(127).index, PIANO_LAYERS.length - 1);
assert.equal(layerFor(0).index, 0, "越界力度夹到最轻层");
assert.equal(layerFor(200).index, PIANO_LAYERS.length - 1, "越界力度夹到最响层");

console.log("piano sampler: all tests passed");
