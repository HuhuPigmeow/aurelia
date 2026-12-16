import assert from "node:assert/strict";
import { appendFile, createEmptyProject, parseMidiFile, setTempos } from "../src/midi.ts";
import { encodeMidi, vlq } from "../src/midi-export.ts";

// ---- 先拼一个小工程（两条轨道、一条变速、一处编辑）----
const p = parseMidiFile("demo.mid", (() => {
  const str = (s: string) => [...s].map((c) => c.charCodeAt(0));
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const u16 = (n: number) => [(n >> 8) & 255, n & 255];
  const track = (ev: number[]) => [...str("MTrk"), ...u32(ev.length), ...ev];
  const header = [...str("MThd"), ...u32(6), ...u16(1), ...u16(3), ...u16(480)];
  const conductor = track([
    0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, // 120 BPM
    0, 0xff, 0x58, 4, 4, 2, 24, 8, // 4/4
    ...vlq(960), 0xff, 0x51, 3, 0x0f, 0x42, 0x40, // 60 BPM
    0, 0xff, 0x2f, 0,
  ]);
  const melody = track([
    0, 0xff, 0x03, 5, ...str("Piano"),
    0, 0x90, 60, 100,
    ...vlq(480), 0x80, 60, 64,
    0, 0x90, 62, 90,
    ...vlq(480), 0x80, 62, 64,
    ...vlq(480), 0xff, 0x2f, 0,
  ]);
  const bass = track([
    0, 0xff, 0x03, 4, ...str("Bass"),
    0, 0x91, 36, 110,
    ...vlq(960), 0x81, 36, 64,
    ...vlq(960), 0xff, 0x2f, 0,
  ]);
  return new Uint8Array([...header, ...conductor, ...melody, ...bass]);
})());

const d = createEmptyProject();
appendFile(d, p);
assert.equal(d.notes.length, 3);
assert.equal(d.tracks.length, 2);

// 模拟一次编辑：把旋律第一个音从 60 改成 61，并把长度拉长一倍
const editMe = d.notes.find((n) => n.pitch === 60 && n.channel === 0);
assert.ok(editMe, "找到旋律首音");
editMe.pitch = 61;
editMe.durTick = 960;

const bytes = encodeMidi(d);
const back = parseMidiFile("exported.mid", bytes);

assert.equal(back.ppq, d.ppq);
assert.equal(back.tracks.length, 2, "轨道数保持");
assert.equal(back.tracks[0].name, "Piano");
assert.equal(back.tracks[1].name, "Bass");

const flat = back.tracks.flatMap((t) => t.notes).sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
assert.equal(flat.length, 3, "音符数保持");
const edited = flat.find((n) => n.startTick === 0 && n.pitch === 61);
assert.ok(edited, "编辑后的音高写回");
assert.equal(edited.vel, 100);
assert.equal(edited.endTick - edited.startTick, 960, "编辑后的长度写回");
assert.equal(edited.channel, 0);
const bass = flat.find((n) => n.pitch === 36);
assert.ok(bass, "低音轨保留");
assert.equal(bass.channel, 1, "通道保持");

// 速度表：两个速度点都在，且 BPM 对得上
assert.equal(back.tempoEvents.length, 2);
assert.equal(Math.round(6e7 / back.tempoEvents[0].uspq), 120);
assert.equal(Math.round(6e7 / back.tempoEvents[1].uspq), 60);
assert.deepEqual(back.timeSigs[0], { tick: 0, num: 4, den: 4 });

// 把小节线/变速后的秒数也还原一致（重新导入后 tick→秒应相同）
const round = createEmptyProject();
appendFile(round, back);
for (const n of round.notes) {
  const src = d.notes.find((x) => x.pitch === n.pitch && x.startTick === n.startTick)!;
  assert.ok(Math.abs(src.start - n.start) < 1e-6, `起点秒数一致 ${n.pitch}@${n.startTick}`);
}

// 空工程：仍然输出一个可解析的文件（只有速度/拍号）
const empty = createEmptyProject();
const emptyBack = parseMidiFile("empty.mid", encodeMidi(empty));
assert.equal(emptyBack.tracks.length, 0);
assert.equal(emptyBack.ppq, 480);

// 0.001 BPM 精度：uspq 取整写回文件
const fine = createEmptyProject();
appendFile(fine, p);
setTempos(fine, [60000000 / 97.123, 60000000 / 97.123]);
const fineBack = parseMidiFile("fine.mid", encodeMidi(fine));
assert.ok(Math.abs(6e7 / fineBack.tempoEvents[0].uspq - 97.123) < 0.01, "0.001 BPM 级别保留");

// VLQ 编码边界
assert.deepEqual(vlq(0), [0]);
assert.deepEqual(vlq(0x7f), [0x7f]);
assert.deepEqual(vlq(0x80), [0x81, 0x00]);
assert.deepEqual(vlq(0x3fff), [0xff, 0x7f]);
assert.deepEqual(vlq(0x4000), [0x81, 0x80, 0x00]);

console.log("midi export: all tests passed");
