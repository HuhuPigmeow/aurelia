import assert from "node:assert/strict";
import { decodeChords, chordOfState, analyzeChords, ChordDetector, NO_CHORD } from "../src/chord.ts";
import type { BeatObservation } from "../src/chord.ts";
import type { MidiData, Note } from "../src/midi.ts";

// 单拍识别：把一组音级（力度相同）当成一拍，取维特比解码的唯一结果
const beat = (pcs: number[], bass: number, downbeat = true): BeatObservation => {
  const chroma = new Float64Array(12);
  for (const p of pcs) chroma[p % 12] += 1;
  return { chroma, bass, downbeat };
};
const name = (pcs: number[], bass: number) => {
  const s = decodeChords([beat(pcs, bass)])[0];
  return chordOfState(s, bass)?.name ?? null;
};

// 1. 基本三和弦与转位
assert.equal(name([0, 4, 7], 0), "C");
assert.equal(name([0, 3, 7], 0), "Cm");
assert.equal(name([0, 4, 7], 4), "C/E", "第一转位应标出低音");
assert.equal(name([0, 4, 7], 7), "C/G", "第二转位应标出低音");
assert.equal(name([3, 7, 10], 3), "E♭");
assert.equal(name([0, 3, 6], 0), "Cdim");
assert.equal(name([0, 5, 7], 0), "Csus4");
assert.equal(name([0, 2, 7], 0), "Csus2");

// 2. 七和弦与同音异名
assert.equal(name([7, 11, 2, 5], 11), "G7/B");
assert.equal(name([0, 4, 7, 10], 0), "C7");
assert.equal(name([0, 4, 7, 11], 0), "Cmaj7");
assert.equal(name([2, 5, 9, 0], 2), "Dm7");
assert.equal(name([9, 0, 4, 7], 9), "Am7", "低音为 A 时应是 Am7");
assert.equal(name([9, 0, 4, 7], 0), "C6", "低音为 C 时应是 C6（与 Am7 同音）");
assert.equal(name([0, 4, 7, 9], 0), "C6");
assert.equal(name([0, 3, 6, 10], 0), "Cm7♭5");
assert.equal(name([0, 3, 6, 9], 3), "E♭dim7", "减七和弦低音 E♭");
assert.match(name([0, 4, 8], 8) ?? "", /^A♭aug$/, "增三和弦低音 A♭");

// 3. 五度音程（power chord）与不是和弦的情况
assert.equal(name([0, 7], 0), "C5");
assert.equal(name([0], 0), null, "单音");
assert.equal(name([0, 4], 0), "C", "只有根音和三音时按三和弦处理（宁可给出和弦，也不要空着）");
assert.equal(name([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 0), null, "十二音半音簇");
assert.equal(name([], -1), null, "无能量");
assert.equal(decodeChords([beat([], -1)])[0], NO_CHORD);

// 4. 经过音不应推翻三和弦
assert.equal(name([0, 4, 7, 2], 0), "C", "C 大三 + 经过音 D");

// 5. 维特比平滑：单拍的噪声不切换和弦；有持续证据时才切换
{
  const obs: BeatObservation[] = [];
  for (let i = 0; i < 8; i++) obs.push(beat([0, 4, 7], 0, i % 4 === 0)); // C
  obs.push(beat([0, 4, 7, 2], 0, false)); // 一拍带经过音 D 的 C，仍然是 C
  for (let i = 0; i < 8; i++) obs.push(beat([5, 9, 0], 5, i % 4 === 0)); // F
  const states = decodeChords(obs);
  const named = (i: number) => chordOfState(states[i], obs[i].bass)?.name ?? null;
  assert.equal(named(4), "C", "单拍的噪声不应打断 C");
  assert.equal(named(8), "C", "噪声那一拍仍是 C");
  assert.equal(named(9), "F", "持续的 F 应在小节线附近切换");
  assert.equal(named(15), "F");
}

// 6. 整首分析：旋律高音不应把 C 大三和弦判成 C6；每拍的旋律都要降权
function note(pitch: number, startTick: number, durTick: number, vel = 100): Note {
  return { track: 0, channel: 0, pitch, vel, start: 0, dur: 0, startTick, durTick } as Note;
}
function song(beats: number[][], ppq = 480): MidiData {
  const notes: Note[] = [];
  beats.forEach((ps, b) => ps.forEach((p) => notes.push(note(p, b * ppq, ppq))));
  notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
  return {
    ppq,
    timeSigs: [{ tick: 0, num: 4, den: 4 }],
    tempos: [{ tick: 0, sec: 0, uspq: 500000 }],
    notes,
    duration: beats.length * 0.5,
    maxNoteDur: ppq,
    files: [],
    tracks: [],
  } as unknown as MidiData;
}
{
  // 前 4 拍：C3 E4 G4 + 高音旋律 A5；后 4 拍：F3 F4 A4 C5 + 旋律 C6
  const cBeat = [48, 64, 67, 81];
  const fBeat = [53, 65, 69, 72, 84];
  const d = song([cBeat, cBeat, cBeat, cBeat, fBeat, fBeat, fBeat, fBeat]);
  const segs = analyzeChords(d);
  assert.equal(segs.length, 2, `应分成两段，实际 ${segs.length}`);
  assert.equal(segs[0].chord?.name, "C");
  assert.equal(segs[0].startTick, 0);
  assert.equal(segs[0].endTick, 4 * 480);
  assert.equal(segs[1].chord?.name, "F");
  assert.equal(segs[1].startTick, 4 * 480);
}

// 7. 播放查表：同一段内任何位置都是同一和弦；空档为 null
{
  const d = song([[48, 64, 67], [48, 64, 67], [], [53, 65, 69, 72]]);
  const det = new ChordDetector();
  det.setData(d);
  assert.equal(det.update(0.1)?.name, "C", "第 0 拍");
  assert.equal(det.update(0.9)?.name, "C", "第 1 拍仍在同一段");
  assert.equal(det.update(1.2), null, "空拍无和弦");
  assert.equal(det.update(1.5)?.name, "F", "第 3 拍是 F");
  det.invalidate();
  assert.equal(det.update(0.1)?.name, "C", "失效后重新分析");
}

// 8. 半拍切换：和弦在半拍（八分音符）处切换，后半拍的和弦也要识别出来，上面叠旋律
{
  const half = 240;
  // 每 4 个八分音符一组：C C C F（F 只占半拍），再 F F C C（C 只占一拍；F 占一拍半）
  const pattern = ["C", "C", "C", "F", "F", "F", "C", "C"];
  const notes: Note[] = [];
  for (let i = 0; i < 32; i++) {
    const ps = pattern[i % 8] === "C" ? [48, 52, 55] : [53, 57, 60];
    for (const p of ps) notes.push(note(p, i * half, half));
    notes.push(note(76 + (i % 3), i * half, half, 90)); // 旋律
  }
  notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
  const d = { ...song([]), notes, duration: 8 } as MidiData;
  const segs = analyzeChords(d);
  for (let i = 0; i < 32; i++) {
    const s = segs.find((x) => x.startTick <= i * half + 10 && i * half + 10 < x.endTick);
    assert.equal(s?.chord?.name, pattern[i % 8], `第 ${i} 个八分音符应为 ${pattern[i % 8]}`);
  }
}

// 9. 琶音 + 旋律：每段只有一两个和弦音，也不能大面积“识别不到”，且和弦要对
{
  const e = 240;
  const prog: [number, number[]][] = [
    [48, [0, 4, 7]], // C
    [45, [0, 3, 7]], // Am
    [41, [0, 4, 7]], // F
    [43, [0, 4, 7]], // G
  ];
  const notes: Note[] = [];
  prog.forEach(([root, iv], bar) => {
    const t0 = bar * 8 * e;
    notes.push(note(root - 12, t0, 8 * e, 80)); // 低音
    for (let k = 0; k < 8; k++) notes.push(note(root + iv[[0, 1, 2, 1][k % 4]], t0 + k * e, e, 60)); // 琶音
    // 旋律：多为和弦音，每组里带一个经过音（和弦音上方一个全音）
    for (let k = 0; k < 8; k++) {
      const tone = root + 24 + iv[[2, 1, 0, 1, 2, 2, 1, 0][k]] + (k === 3 || k === 6 ? 2 : 0);
      notes.push(note(tone, t0 + k * e, e, 95));
    }
  });
  notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
  const d = { ...song([]), notes, duration: 8 } as MidiData;
  const segs = analyzeChords(d);
  const want = ["C", "Am", "F", "G"];
  let hit = 0;
  let none = 0;
  let total = 0;
  for (let t = 0; t < 4 * 8 * e; t += 30) {
    const s = segs.find((x) => x.startTick <= t && t < x.endTick);
    total++;
    if (!s?.chord) none++;
    else if (s.chord.name.split("/")[0] === want[Math.floor(t / (8 * e))]) hit++;
  }
  assert.ok(none / total < 0.05, `含旋律的琶音曲“无和弦”占比应很低，实际 ${(none / total).toFixed(2)}`);
  assert.ok(hit / total > 0.8, `琶音曲和弦准确率应 > 80%，实际 ${(hit / total).toFixed(2)}`);
}

console.log("chord recognition: all tests passed");
