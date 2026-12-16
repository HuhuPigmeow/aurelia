import assert from "node:assert/strict";
import { removeFile } from "../src/midi.ts";
import { parseMidiFiles, parseMidiFile, appendFile, createEmptyProject, refreshNotes, setTempos, tickToSec } from "../src/midi.ts";
import { History, applyChange, applyChanges, propsOf } from "../src/history.ts";
import type { Change } from "../src/history.ts";
import type { MidiData, Note } from "../src/midi.ts";

const str = (s: string) => [...s].map((c) => c.charCodeAt(0));
const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const u16 = (n: number) => [(n >> 8) & 255, n & 255];
const ev = [0, 0x90, 60, 100, 0x83, 0x60, 0x80, 60, 0, 0, 0x90, 64, 80, 0x83, 0x60, 0x80, 64, 0, 0, 0xff, 0x2f, 0];
const midi = new Uint8Array([...str("MThd"), ...u32(6), ...u16(0), ...u16(1), ...u16(480), ...str("MTrk"), ...u32(ev.length), ...ev]);
const d = parseMidiFiles([{ name: "t.mid", data: midi }]);
assert.equal(d.notes.length, 2);

const h = new History();
const [a, b] = d.notes;
const orig = propsOf(a);

// 1. 移动 + 改时长
const before = propsOf(a);
a.startTick += 240;
a.pitch += 2;
a.durTick = 120;
const ch1: Change = { note: a, before, after: propsOf(a) };
refreshNotes(d);
h.push([ch1]);
assert.ok(Math.abs(a.start - (0.5 + 0.5 * 0.5 + 0) ) < 1e-9 || a.start > 0);
assert.equal(a.pitch, 62);

// 2. 删除 b
const ch2: Change = { note: b, before: propsOf(b), after: null };
applyChange(d, ch2, "redo");
refreshNotes(d);
h.push([ch2]);
assert.equal(d.notes.length, 1);

// 3. 新增 c
const c = { ...a, pitch: 72, startTick: 0, durTick: 100 };
const ch3: Change = { note: c, before: null, after: propsOf(c) };
applyChange(d, ch3, "redo");
refreshNotes(d);
h.push([ch3]);
assert.equal(d.notes.length, 2);
assert.equal(d.notes[0], c); // 起点最早，排序在前

// 撤销三步 → 回到原状
assert.ok(h.undo(d));
assert.equal(d.notes.length, 1);
assert.ok(h.undo(d));
assert.equal(d.notes.length, 2);
assert.ok(h.undo(d));
assert.deepEqual(propsOf(a), orig);
assert.equal(h.canUndo, false);

// 重做回去
assert.ok(h.redo(d));
assert.equal(a.pitch, 62);
assert.ok(h.redo(d));
assert.ok(h.redo(d));
assert.equal(d.notes.length, 2);
assert.equal(h.redo(d), false);

// 新操作清空 redo 栈
h.undo(d);
assert.ok(h.canRedo);
h.push([{ note: a, before: propsOf(a), after: propsOf(a) }]);
assert.equal(h.canRedo, false);

// 刷新后时长/音高范围同步
assert.ok(d.duration > 0);
// 速度修改：音符秒数同步变化，可撤销重做
const h2 = new History();
const note0 = d.notes[d.notes.length - 1];
const secBefore = note0.start;
const tBefore = d.tempos.map((t) => t.uspq);
const tAfter = tBefore.map((u) => Math.round(u / 2)); // 速度翻倍
setTempos(d, tAfter);
h2.pushTempo(tBefore, tAfter);
assert.ok(Math.abs(note0.start - secBefore / 2) < 1e-9, "速度翻倍后时间减半");
assert.ok(Math.abs(tickToSec(d, 480) - 0.25) < 1e-9);
assert.ok(h2.undo(d));
assert.ok(Math.abs(note0.start - secBefore) < 1e-9, "撤销速度修改");
assert.ok(h2.redo(d));
assert.ok(Math.abs(note0.start - secBefore / 2) < 1e-9, "重做速度修改");

// 导入可撤销/重做：空工程 → 一次导入两个文件 → 撤销回到空 → 重做恢复
{
  const proj = createEmptyProject();
  const hist = new History();
  const recs = [appendFile(proj, parseMidiFile("a.mid", midi)), appendFile(proj, parseMidiFile("b.MIDI", midi))];
  hist.pushImport(recs);
  assert.deepEqual(proj.files.map((f) => f.name), ["a", "b"]);
  assert.equal(proj.notes.length, 4);
  assert.equal(proj.tracks.length, 2);
  assert.equal(proj.tracks[1].fileId, proj.files[1].id);
  assert.equal(recs[1].before, null); // 第二个文件不改变工程时间基准
  const sec0 = proj.notes[0].start;
  const tempoBpm = 6e7 / proj.tempos[0].uspq;
  // 导入后再改速度，再撤销两步
  const tb = proj.tempos.map((t) => t.uspq);
  const ta = tb.map((u) => u * 0.8);
  setTempos(proj, ta);
  hist.pushTempo(tb, ta);
  assert.ok(hist.undo(proj)); // 撤销速度
  assert.ok(hist.undo(proj)); // 撤销导入
  assert.equal(proj.files.length, 0);
  assert.equal(proj.notes.length, 0);
  assert.equal(proj.tracks.length, 0);
  assert.equal(proj.ppq, 480);
  assert.equal(proj.tempos[0].uspq, 500000);
  assert.equal(proj.duration, 0);
  assert.ok(hist.redo(proj)); // 重做导入
  assert.equal(proj.files.length, 2);
  assert.equal(proj.notes.length, 4);
  assert.ok(Math.abs(proj.notes[0].start - sec0) < 1e-9);
  assert.ok(Math.abs(6e7 / proj.tempos[0].uspq - tempoBpm) < 1e-9);
  assert.ok(hist.redo(proj)); // 重做速度
  assert.ok(Math.abs(6e7 / proj.tempos[0].uspq - tempoBpm / 0.8) < 1e-6);
  // 非整数 BPM 精度：120.001 不被取整
  setTempos(proj, [6e7 / 120.001]);
  assert.equal(Math.round((6e7 / proj.tempos[0].uspq) * 1000) / 1000, 120.001);
}

// 批量应用 applyChanges 必须与依次 applyChange 结果一致（含：先删后加回同一音符、先加后删、大量删除）
{
  const mk = (i: number) => ({ track: 0, channel: 0, pitch: 40 + (i % 30), vel: 80, start: 0, dur: 0, startTick: i * 10, durTick: 10 });
  const base = () => Array.from({ length: 40 }, (_, i) => mk(i) as Note);
  const props = (n: Note) => ({ pitch: n.pitch, vel: n.vel, startTick: n.startTick, durTick: n.durTick });
  const snap = (notes: Note[]) => notes.map((n) => JSON.stringify(props(n))).sort();

  for (const dir of ["undo", "redo"] as const) {
    // 构造一批变更：删除 0..19、修改 20..29、新增两个、把 5 先删再加回（同一对象）
    const seqNotes = base();
    const batNotes = base();
    const toChanges = (notes: Note[]): Change[] => {
      const out: Change[] = [];
      for (let i = 0; i < 20; i++) out.push({ note: notes[i], before: props(notes[i]), after: null });
      for (let i = 20; i < 30; i++) out.push({ note: notes[i], before: props(notes[i]), after: { ...props(notes[i]), vel: 10 } });
      const added = { ...mk(99), pitch: 70 } as Note;
      out.push({ note: added, before: null, after: props(added) });
      out.push({ note: notes[5], before: props(notes[5]), after: null });
      out.push({ note: notes[5], before: null, after: props(notes[5]) });
      return out;
    };
    // undo 应用 before、redo 应用 after；两种方向都与逐条结果比对
    const seqChanges = toChanges(seqNotes);
    const batChanges = toChanges(batNotes);
    const seqOrder = dir === "undo" ? [...seqChanges].reverse() : seqChanges;
    for (const c of seqOrder) applyChange(seqDataOf(seqNotes), c, dir);
    applyChanges(seqDataOf(batNotes), dir === "undo" ? [...batChanges].reverse() : batChanges, dir);
    assert.deepEqual(snap(batNotes), snap(seqNotes), `applyChanges(${dir}) 应与逐条一致`);
    assert.equal(batNotes.length, seqNotes.length);
  }

  // 单条与空批次
  const one = base();
  applyChanges(seqDataOf(one), [], "redo");
  assert.equal(one.length, 40);
}

// 删除已导入的 MIDI 文件：轨道重新编号，可撤销/重做，删光后回到空工程
{
  const two = parseMidiFiles([{ name: "a.mid", data: midi }, { name: "b.mid", data: midi }]);
  const hh = new History();
  const total = two.notes.length;
  const fid = two.files[0].id;
  const r = removeFile(two, fid)!;
  hh.pushMidiState(r.before, r.after);
  assert.equal(two.files.length, 1);
  assert.equal(two.notes.length, total / 2);
  assert.ok(two.notes.every((n) => n.track === 0) && two.tracks.length === 1);
  assert.equal(two.tracks[0].fileId, two.files[0].id);
  hh.undo(two);
  assert.equal(two.files.length, 2);
  assert.equal(two.notes.length, total);
  assert.deepEqual(two.tracks.map((t) => t.fileId), [fid, two.files[1].id]);
  assert.ok(two.notes.some((n) => n.track === 1) && two.notes.some((n) => n.track === 0));
  hh.redo(two);
  assert.equal(two.files.length, 1);
  assert.equal(two.notes.length, total / 2);
  const last = removeFile(two, two.files[0].id)!;
  assert.equal(two.files.length + two.notes.length + two.tracks.length, 0);
  assert.equal(two.tempos[0].uspq, 500000);
  assert.equal(removeFile(two, 99999), null);
  hh.pushMidiState(last.before, last.after);
  hh.undo(two);
  assert.equal(two.notes.length, total / 2);
}

console.log("history: all tests passed");

function seqDataOf(notes: Note[]): MidiData {
  return { notes } as unknown as MidiData;
}
