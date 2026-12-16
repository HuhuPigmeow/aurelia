// 撤销 / 重做：记录“音符属性的前后值”，不存整份快照。
import type { ImportRecord, MidiData, Note } from "./midi.ts";
import type { AudioTrack } from "./audio.ts";
import { applyImport, applyMidiState, refreshNotes, setTempos } from "./midi.ts";
import type { MidiState } from "./midi.ts";

export interface Props {
  pitch: number;
  vel: number;
  startTick: number;
  durTick: number;
}

/** before 为 null 表示新增；after 为 null 表示删除 */
export interface Change {
  note: Note;
  before: Props | null;
  after: Props | null;
}

export const propsOf = (n: Note): Props => ({ pitch: n.pitch, vel: n.vel, startTick: n.startTick, durTick: n.durTick });

export function applyChange(d: MidiData, c: Change, dir: "undo" | "redo"): void {
  const target = dir === "redo" ? c.after : c.before;
  const idx = d.notes.indexOf(c.note);
  if (target === null) {
    if (idx >= 0) d.notes.splice(idx, 1);
  } else {
    if (idx < 0) d.notes.push(c.note);
    Object.assign(c.note, target);
  }
}

/**
 * 批量应用一组变更，结果与依次调用 applyChange 相同；但删除只扫描一次数组。
 * 逐条 indexOf + splice 在删除/撤销大量音符（如全选后 Delete）时是 O(n²)。
 */
export function applyChanges(d: MidiData, changes: Change[], dir: "undo" | "redo"): void {
  if (changes.length === 1) {
    applyChange(d, changes[0], dir);
    return;
  }
  const present = new Set<Note>(d.notes); // 当前在数组里的音符
  const removed = new Set<Note>(); // 原本在数组里、本次被移出的音符（稍后统一过滤）
  for (const c of changes) {
    const target = dir === "redo" ? c.after : c.before;
    if (target === null) {
      if (present.has(c.note)) {
        present.delete(c.note);
        removed.add(c.note);
      }
    } else {
      if (!present.has(c.note)) {
        present.add(c.note);
        // 先被移出又被放回：仍在数组里，只需撤销移出标记，避免重复
        if (removed.has(c.note)) removed.delete(c.note);
        else d.notes.push(c.note);
      }
      Object.assign(c.note, target);
    }
  }
  if (removed.size) {
    let j = 0;
    for (let i = 0; i < d.notes.length; i++) {
      const n = d.notes[i];
      if (!removed.has(n)) d.notes[j++] = n;
    }
    d.notes.length = j;
  }
}

type Entry =
  | { kind: "notes"; changes: Change[] }
  | { kind: "tempo"; before: number[]; after: number[] }
  | { kind: "import"; records: ImportRecord[]; audioBefore?: AudioTrack[]; audioAfter?: AudioTrack[] }
  | { kind: "audio-state"; before: AudioTrack[]; after: AudioTrack[] }
  | { kind: "midi-state"; before: MidiState; after: MidiState };

export class History {
  private undoStack: Entry[] = [];
  private redoStack: Entry[] = [];
  private limit = 300;

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }
  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  private add(e: Entry): void {
    this.undoStack.push(e);
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  /** 音符变更已经应用到数据上，这里只入栈 */
  push(changes: Change[]): void {
    if (changes.length) this.add({ kind: "notes", changes });
  }

  /** 速度变更已经应用，记录各速度点变更前后的 uspq */
  pushTempo(before: number[], after: number[]): void {
    this.add({ kind: "tempo", before, after });
  }

  /** 一次导入（可含多个文件）已经应用，这里只入栈 */
  pushImport(records: ImportRecord[], audioBefore?: AudioTrack[], audioAfter?: AudioTrack[]): void {
    if (records.length || audioBefore !== undefined && audioAfter !== undefined) {
      this.add({ kind: "import", records, audioBefore, audioAfter });
    }
  }

  /** 音频轨道列表变更（例如删除音轨）记录前后状态，以便 Ctrl+Z / Ctrl+Y。 */
  pushAudioState(before: AudioTrack[], after: AudioTrack[]): void {
    this.add({ kind: "audio-state", before, after });
  }

  /** 删除了一个 MIDI 文件（已应用），记录删除前后的快照 */
  pushMidiState(before: MidiState, after: MidiState): void {
    this.add({ kind: "midi-state", before, after });
  }

  undo(d: MidiData, audioTracks?: AudioTrack[]): boolean {
    const e = this.undoStack.pop();
    if (!e) return false;
    if (e.kind === "tempo") setTempos(d, e.before);
    else if (e.kind === "midi-state") applyMidiState(d, e.before);
    else if (e.kind === "audio-state") {
      if (audioTracks) audioTracks.splice(0, audioTracks.length, ...e.before);
    } else if (e.kind === "import") {
      if (e.records.length) {
        for (let i = e.records.length - 1; i >= 0; i--) applyImport(d, e.records[i], "undo");
        refreshNotes(d);
      }
      if (audioTracks && e.audioBefore) audioTracks.splice(0, audioTracks.length, ...e.audioBefore);
    } else {
      applyChanges(d, [...e.changes].reverse(), "undo");
      refreshNotes(d);
    }
    this.redoStack.push(e);
    return true;
  }

  redo(d: MidiData, audioTracks?: AudioTrack[]): boolean {
    const e = this.redoStack.pop();
    if (!e) return false;
    if (e.kind === "tempo") setTempos(d, e.after);
    else if (e.kind === "midi-state") applyMidiState(d, e.after);
    else if (e.kind === "audio-state") {
      if (audioTracks) audioTracks.splice(0, audioTracks.length, ...e.after);
    } else if (e.kind === "import") {
      if (e.records.length) {
        for (const r of e.records) applyImport(d, r, "redo");
        refreshNotes(d);
      }
      if (audioTracks && e.audioAfter) audioTracks.splice(0, audioTracks.length, ...e.audioAfter);
    } else {
      applyChanges(d, e.changes, "redo");
      refreshNotes(d);
    }
    this.undoStack.push(e);
    return true;
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }
}
