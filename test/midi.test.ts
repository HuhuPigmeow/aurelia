import assert from "node:assert/strict";
import { parseMidiFiles, tickToSec, secToTick, createEmptyProject, refreshNotes } from "../src/midi.ts";

// ---- 手工构造 SMF ----
const vlq = (n: number) => {
  const out = [n & 0x7f];
  while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80);
  return out;
};
const str = (s: string) => [...s].map((c) => c.charCodeAt(0));
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number) => [(n >> 8) & 255, n & 255];
const track = (ev: number[]) => [...str("MTrk"), ...u32(ev.length), ...ev];
const header = (fmt: number, n: number, ppq: number) => [...str("MThd"), ...u32(6), ...u16(fmt), ...u16(n), ...u16(ppq)];

// 480 PPQ。轨道0: 速度 120 BPM → tick 960 处改为 60 BPM；拍号 3/4
const conductor = track([
  0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20, // 500000us = 120bpm
  0, 0xff, 0x58, 4, 3, 2, 24, 8, // 3/4
  ...vlq(960), 0xff, 0x51, 3, 0x0f, 0x42, 0x40, // 1000000us = 60bpm
  0, 0xff, 0x2f, 0,
]);
// 轨道1: 名称；C4 on/off；使用 running status + vel=0 当 note off；一个未闭合音符
const melody = track([
  0, 0xff, 0x03, 5, ...str("Lead!"),
  0, 0x90, 60, 100, // C4 on @0
  ...vlq(480), 60, 0, // running status, vel 0 => off @480
  0, 64, 50, // E4 on @480 (running status)
  ...vlq(480), 0x80, 64, 0, // off @960
  0, 0x91, 67, 127, // ch1 G4 on @960 —— 不闭合
  ...vlq(480), 0xff, 0x2f, 0, // end @1440
]);

const midi = new Uint8Array([...header(1, 2, 480), ...conductor, ...melody]);
const d = parseMidiFiles([{ name: "t.mid", data: midi }]);

assert.equal(d.ppq, 480);
assert.equal(d.tracks.length, 1);
assert.equal(d.tracks[0].name, "Lead!");
assert.equal(d.files[0].name, "t"); // 文件名不含后缀
assert.equal(d.tracks[0].fileId, d.files[0].id);
assert.equal(d.notes.length, 3);
assert.deepEqual(d.timeSigs[0], { tick: 0, num: 3, den: 4 });

const [a, b, c] = d.notes;
assert.equal(a.pitch, 60);
assert.equal(a.vel, 100);
assert.ok(Math.abs(a.start - 0) < 1e-9);
assert.ok(Math.abs(a.dur - 0.5) < 1e-9); // 480 tick @120bpm = 0.5s
assert.equal(b.pitch, 64);
assert.ok(Math.abs(b.start - 0.5) < 1e-9);
assert.ok(Math.abs(b.dur - 0.5) < 1e-9);
assert.equal(c.pitch, 67);
assert.equal(c.channel, 1);
assert.ok(Math.abs(c.start - 1.0) < 1e-9); // tick 960 = 1.0s
assert.ok(Math.abs(c.dur - 1.0) < 1e-9); // 480 tick @60bpm = 1.0s（速度变化后）

// tick <-> sec 互逆，且跨速度点正确
assert.ok(Math.abs(tickToSec(d, 1440) - 2.0) < 1e-9);
assert.ok(Math.abs(secToTick(d, 2.0) - 1440) < 1e-6);
assert.ok(Math.abs(d.duration - 2.0) < 1e-9);
assert.equal(d.minPitch, 60);
assert.equal(d.maxPitch, 67);

// 多文件合并：叠加为多轨
const d2 = parseMidiFiles([
  { name: "a.mid", data: midi },
  { name: "b.mid", data: midi },
]);
assert.equal(d2.tracks.length, 2);
assert.equal(d2.notes.length, 6);

// 非法输入
assert.throws(() => parseMidiFiles([{ name: "x", data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) }]));

// 播放终点：最后一个音符所在小节的末尾（音符恰好结束在小节线上则就是该线）
{
  const e = createEmptyProject(); // 4/4
  const bar = e.ppq * 4;
  assert.equal(e.endTick, 0);
  const mk = (startTick: number, durTick: number) => ({ channel: 0, pitch: 60, vel: 90, startTick, durTick, start: 0, dur: 0, track: 0 } as any);
  e.notes.push(mk(0, bar * 2)); // 恰好结束在第 2 小节末
  refreshNotes(e);
  assert.equal(e.endTick, bar * 2);
  e.notes.push(mk(bar * 2, 10)); // 进入第 3 小节一点点 → 终点是第 3 小节末
  refreshNotes(e);
  assert.equal(e.endTick, bar * 3);
  assert.ok(Math.abs(e.endSec - tickToSec(e, bar * 3)) < 1e-9);
  e.notes.length = 0;
  e.notes.push(mk(5, 100)); // 不满一小节 → 第 1 小节末
  refreshNotes(e);
  assert.equal(e.endTick, bar);
}

console.log("midi parser: all tests passed");
