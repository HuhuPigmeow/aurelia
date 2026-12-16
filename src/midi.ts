// 零依赖 SMF（Standard MIDI File）解析器 + 工程数据模型。
// 只用可擦除的 TS 语法，便于 Node 直接跑测试。

export interface Note {
  track: number; // 全局轨道序号（对应 MidiData.tracks 的下标）
  channel: number; // 0-15
  pitch: number; // 0-127
  vel: number; // 1-127
  start: number; // 秒
  dur: number; // 秒
  startTick: number;
  durTick: number;
}

export interface TrackInfo {
  name: string;
  channels: number[];
  noteCount: number;
  fileId: number; // 所属 MIDI 文件
}

/** 一个导入的 MIDI 文件；name 不含后缀 */
export interface FileInfo {
  id: number;
  name: string;
}

export interface TempoPoint {
  tick: number;
  sec: number; // 该点对应的绝对秒数
  uspq: number; // 微秒 / 四分音符（保持浮点，才能支持 0.001 BPM 的精度）
}

export interface TimeSig {
  tick: number;
  num: number;
  den: number;
}

export interface MidiData {
  ppq: number;
  notes: Note[]; // 按 start 升序
  tracks: TrackInfo[];
  files: FileInfo[];
  tempos: TempoPoint[];
  timeSigs: TimeSig[];
  duration: number; // 秒
  endTick: number; // 播放终点：最后一个音符结束所在小节的末尾（音符恰在小节线结束则就是该线）
  endSec: number; // 同上，秒
  maxNoteDur: number; // 秒，用于可视区间裁剪
  minPitch: number;
  maxPitch: number;
}

class Reader {
  buf: Uint8Array;
  pos = 0;
  constructor(buf: Uint8Array, pos = 0) {
    this.buf = buf;
    this.pos = pos;
  }
  u8(): number {
    if (this.pos >= this.buf.length) throw new Error("Unexpected end of MIDI data");
    return this.buf[this.pos++];
  }
  u16(): number {
    return (this.u8() << 8) | this.u8();
  }
  u32(): number {
    return ((this.u8() << 24) | (this.u8() << 16) | (this.u8() << 8) | this.u8()) >>> 0;
  }
  vlq(): number {
    let v = 0;
    for (let i = 0; i < 4; i++) {
      const b = this.u8();
      v = (v << 7) | (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
    return v;
  }
  str(n: number): string {
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.u8());
    return s;
  }
  skip(n: number) {
    this.pos += n;
  }
}

interface RawNote {
  channel: number;
  pitch: number;
  vel: number;
  startTick: number;
  endTick: number;
}

/** 解析结果（尚未进入工程），tick 为文件自己的 PPQ */
export interface ParsedFile {
  id: number;
  name: string;
  ppq: number;
  tracks: { name: string; notes: RawNote[] }[];
  tempoEvents: { tick: number; uspq: number }[];
  timeSigs: TimeSig[];
}

let nextFileId = 1;
export function reserveFileIdsAfter(id: number) {
  nextFileId = Math.max(nextFileId, Math.floor(id) + 1);
}
const displayName = (n: string) => n.replace(/\.(mid|midi)$/i, "");

/** 解析单个 MIDI 文件 */
export function parseMidiFile(name: string, data: Uint8Array): ParsedFile {
  const r = new Reader(data);
  if (r.str(4) !== "MThd") throw new Error(`${name}: not a valid MIDI file`);
  const hdrLen = r.u32();
  r.u16(); // format（0/1/2 都按“同时播放”处理）
  const ntrks = r.u16();
  const division = r.u16();
  r.pos = 8 + hdrLen; // 跳到头部之后
  if (division & 0x8000) throw new Error(`${name}: SMPTE time code is not supported`);

  const tempoEvents: { tick: number; uspq: number }[] = [];
  const timeSigs: TimeSig[] = [];
  const tracks: { name: string; notes: RawNote[] }[] = [];

  for (let t = 0; t < ntrks && r.pos < data.length; t++) {
    const id = r.str(4);
    const len = r.u32();
    const end = Math.min(r.pos + len, data.length);
    if (id !== "MTrk") {
      r.pos = end;
      continue;
    }
    let tick = 0;
    let status = 0;
    let trackName = "";
    const notes: RawNote[] = [];
    const open = new Map<number, { tick: number; vel: number }[]>();
    const closeNote = (ch: number, pitch: number, atTick: number) => {
      const stack = open.get(ch * 128 + pitch);
      const on = stack?.shift();
      if (on) notes.push({ channel: ch, pitch, vel: on.vel, startTick: on.tick, endTick: Math.max(atTick, on.tick) });
    };

    while (r.pos < end) {
      tick += r.vlq();
      let b = r.u8();
      if (b < 0x80) {
        // running status
        r.pos--;
        b = status;
      } else if (b < 0xf0) {
        status = b;
      }
      if (b === 0xff) {
        const type = r.u8();
        const mlen = r.vlq();
        if (type === 0x2f) {
          r.skip(mlen);
          break;
        } else if (type === 0x51 && mlen === 3) {
          tempoEvents.push({ tick, uspq: (r.u8() << 16) | (r.u8() << 8) | r.u8() });
        } else if (type === 0x58 && mlen >= 2) {
          const num = r.u8();
          const den = 2 ** r.u8();
          r.skip(mlen - 2);
          timeSigs.push({ tick, num, den });
        } else if (type === 0x03) {
          if (!trackName) trackName = r.str(mlen);
          else r.skip(mlen);
        } else {
          r.skip(mlen);
        }
      } else if (b === 0xf0 || b === 0xf7) {
        r.skip(r.vlq());
      } else {
        const hi = b & 0xf0;
        const ch = b & 0x0f;
        if (hi === 0x90) {
          const pitch = r.u8();
          const vel = r.u8();
          if (vel === 0) closeNote(ch, pitch, tick);
          else {
            const k = ch * 128 + pitch;
            const stack = open.get(k) ?? [];
            stack.push({ tick, vel });
            open.set(k, stack);
          }
        } else if (hi === 0x80) {
          const pitch = r.u8();
          r.u8();
          closeNote(ch, pitch, tick);
        } else if (hi === 0xc0 || hi === 0xd0) {
          r.u8();
        } else {
          r.u8();
          r.u8();
        }
      }
    }
    // 未闭合的音符在轨道结尾截断
    for (const [k, stack] of open) {
      for (const on of stack) {
        notes.push({ channel: (k / 128) | 0, pitch: k % 128, vel: on.vel, startTick: on.tick, endTick: Math.max(tick, on.tick + 1) });
      }
    }
    r.pos = end;
    if (notes.length) tracks.push({ name: trackName, notes });
  }
  return { id: nextFileId++, name: displayName(name), ppq: division, tracks, tempoEvents, timeSigs };
}

// ---------- 工程 ----------

/** 常驻的空工程：永远存在，导入 = 往里追加文件 */
export function createEmptyProject(): MidiData {
  return {
    ppq: 480,
    notes: [],
    tracks: [],
    files: [],
    tempos: [{ tick: 0, sec: 0, uspq: 500000 }],
    timeSigs: [{ tick: 0, num: 4, den: 4 }],
    duration: 0,
    endTick: 0,
    endSec: 0,
    maxNoteDur: 0,
    minPitch: 48,
    maxPitch: 72,
  };
}

export interface TimingSnapshot {
  ppq: number;
  tempos: TempoPoint[];
  timeSigs: TimeSig[];
}

/** 一次文件导入的完整记录，撤销/重做用 */
export interface ImportRecord {
  file: FileInfo;
  tracks: TrackInfo[];
  notes: Note[];
  before: TimingSnapshot | null; // 仅工程里第一个文件会改变 PPQ/速度/拍号
  after: TimingSnapshot | null;
}

const snapshot = (d: MidiData): TimingSnapshot => ({
  ppq: d.ppq,
  tempos: d.tempos.map((t) => ({ ...t })),
  timeSigs: d.timeSigs.map((s) => ({ ...s })),
});
const restore = (d: MidiData, s: TimingSnapshot) => {
  d.ppq = s.ppq;
  d.tempos = s.tempos.map((t) => ({ ...t }));
  d.timeSigs = s.timeSigs.map((x) => ({ ...x }));
};

function buildTempos(ppq: number, events: { tick: number; uspq: number }[]): TempoPoint[] {
  const ev = [...events].sort((a, b) => a.tick - b.tick);
  const tempos: TempoPoint[] = [{ tick: 0, sec: 0, uspq: 500000 }];
  for (const e of ev) {
    const last = tempos[tempos.length - 1];
    if (e.tick === last.tick) {
      last.uspq = e.uspq;
      continue;
    }
    tempos.push({ tick: e.tick, sec: last.sec + ((e.tick - last.tick) * last.uspq) / 1e6 / ppq, uspq: e.uspq });
  }
  return tempos;
}

/**
 * 把解析好的文件追加进工程。
 * 工程的 PPQ / 速度表 / 拍号取自第一个导入的文件；之后导入的文件按 tick 对齐叠加，
 * 其 PPQ 自动换算，自带的速度信息被忽略。
 */
export function appendFile(d: MidiData, p: ParsedFile): ImportRecord {
  let before: TimingSnapshot | null = null;
  let after: TimingSnapshot | null = null;
  if (d.files.length === 0) {
    before = snapshot(d);
    d.ppq = p.ppq;
    d.tempos = buildTempos(p.ppq, p.tempoEvents);
    const sigs = [...p.timeSigs].sort((a, b) => a.tick - b.tick);
    if (!sigs.length || sigs[0].tick > 0) sigs.unshift({ tick: 0, num: 4, den: 4 });
    d.timeSigs = sigs;
    after = snapshot(d);
  }
  const scale = d.ppq / p.ppq;
  const file: FileInfo = { id: p.id, name: p.name };
  const tracks: TrackInfo[] = [];
  const notes: Note[] = [];
  for (const rt of p.tracks) {
    const ti = d.tracks.length + tracks.length;
    const chs = new Set<number>();
    for (const n of rt.notes) {
      chs.add(n.channel);
      const s = Math.round(n.startTick * scale);
      const e = Math.round(n.endTick * scale);
      notes.push({ track: ti, channel: n.channel, pitch: n.pitch, vel: n.vel, start: 0, dur: 0, startTick: s, durTick: Math.max(0, e - s) });
    }
    tracks.push({ name: rt.name || `Track ${ti + 1}`, channels: [...chs].sort((a, b) => a - b), noteCount: rt.notes.length, fileId: file.id });
  }
  d.files.push(file);
  d.tracks.push(...tracks);
  d.notes.push(...notes);
  refreshNotes(d);
  return { file, tracks, notes, before, after };
}

/** 工程里 MIDI 部分的完整快照（删除文件的撤销/重做用）：音符保持同一对象引用，只记下各自的轨道下标 */
export interface MidiState {
  files: FileInfo[];
  tracks: TrackInfo[];
  notes: Note[];
  noteTrack: number[];
  timing: TimingSnapshot;
}

export function captureMidiState(d: MidiData): MidiState {
  return {
    files: d.files.map((f) => ({ ...f })),
    tracks: d.tracks.map((t) => ({ ...t, channels: [...t.channels] })),
    notes: [...d.notes],
    noteTrack: d.notes.map((n) => n.track),
    timing: snapshot(d),
  };
}

export function applyMidiState(d: MidiData, st: MidiState): void {
  d.files = st.files.map((f) => ({ ...f }));
  d.tracks = st.tracks.map((t) => ({ ...t, channels: [...t.channels] }));
  d.notes = [...st.notes];
  st.notes.forEach((n, i) => (n.track = st.noteTrack[i]));
  restore(d, st.timing);
  refreshNotes(d);
}

/**
 * 从工程里删除一个已导入的 MIDI 文件（它的轨道和音符），其余轨道重新编号。
 * 删光所有文件后回到空工程的默认速度/拍号。返回删除前后的快照供撤销；找不到则返回 null。
 */
export function removeFile(d: MidiData, fileId: number): { before: MidiState; after: MidiState } | null {
  if (!d.files.some((f) => f.id === fileId)) return null;
  const before = captureMidiState(d);
  const remap = new Map<number, number>();
  const tracks: TrackInfo[] = [];
  d.tracks.forEach((t, i) => {
    if (t.fileId === fileId) return;
    remap.set(i, tracks.length);
    tracks.push(t);
  });
  d.notes = d.notes.filter((n) => remap.has(n.track));
  for (const n of d.notes) n.track = remap.get(n.track)!;
  d.tracks = tracks;
  d.files = d.files.filter((f) => f.id !== fileId);
  if (!d.files.length) restore(d, snapshot(createEmptyProject()));
  refreshNotes(d);
  return { before, after: captureMidiState(d) };
}

/** 重做 = 加回；撤销 = 移除（调用方负责随后 refreshNotes） */
export function applyImport(d: MidiData, rec: ImportRecord, dir: "undo" | "redo"): void {
  if (dir === "redo") {
    if (rec.after) restore(d, rec.after);
    d.files.push(rec.file);
    d.tracks.push(...rec.tracks);
    d.notes.push(...rec.notes);
  } else {
    const gone = new Set(rec.notes);
    d.notes = d.notes.filter((n) => !gone.has(n));
    d.tracks.length -= rec.tracks.length;
    d.files.length -= 1;
    if (rec.before) restore(d, rec.before);
  }
}

/** 一次解析多个文件并合成一个新工程（测试与脚本用） */
export function parseMidiFiles(files: { name: string; data: Uint8Array }[]): MidiData {
  const d = createEmptyProject();
  for (const f of files) appendFile(d, parseMidiFile(f.name, f.data));
  return d;
}

// ---------- 时间换算 ----------

/** 最后一个 tick <= 给定值的速度点下标 */
function tempoIndexByTick(d: MidiData, tick: number): number {
  let lo = 0;
  let hi = d.tempos.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (d.tempos[mid].tick <= tick) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function tickToSec(d: MidiData, tick: number): number {
  const t = d.tempos[tempoIndexByTick(d, tick)];
  return t.sec + ((tick - t.tick) * t.uspq) / 1e6 / d.ppq;
}

export function secToTick(d: MidiData, sec: number): number {
  let lo = 0;
  let hi = d.tempos.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (d.tempos[mid].sec <= sec) lo = mid;
    else hi = mid - 1;
  }
  const t = d.tempos[lo];
  return t.tick + ((sec - t.sec) * 1e6 * d.ppq) / t.uspq;
}

/**
 * 以 tick 为准重新计算所有音符的秒数、排序，并刷新时长/音高范围。
 * 编辑、撤销、重做、导入之后都要调用。
 */
export function refreshNotes(d: MidiData): void {
  let dur = 0;
  let lastEndTick = 0;
  let maxDur = 0;
  let lo = 127;
  let hi = 0;
  for (const n of d.notes) {
    n.start = tickToSec(d, n.startTick);
    n.dur = Math.max(tickToSec(d, n.startTick + n.durTick) - n.start, 0.001);
    if (n.start + n.dur > dur) dur = n.start + n.dur;
    if (n.startTick + n.durTick > lastEndTick) lastEndTick = n.startTick + n.durTick;
    if (n.dur > maxDur) maxDur = n.dur;
    if (n.pitch < lo) lo = n.pitch;
    if (n.pitch > hi) hi = n.pitch;
  }
  d.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  d.duration = dur;
  // 播放终点按小节对齐（小节长度取第一个拍号，与标尺/演奏页分页一致）
  const ts = d.timeSigs[0] ?? { num: 4, den: 4 };
  const barTicks = Math.max(1, Math.round((d.ppq * 4 * ts.num) / ts.den));
  d.endTick = lastEndTick > 0 ? Math.ceil(lastEndTick / barTicks) * barTicks : 0;
  d.endSec = d.endTick > 0 ? tickToSec(d, d.endTick) : 0;
  d.maxNoteDur = maxDur;
  d.minPitch = d.notes.length ? lo : 48;
  d.maxPitch = d.notes.length ? hi : 72;
}

/** 整体替换各速度点的 uspq（微秒/四分音符），重算每个速度点的绝对秒数与全部音符时间 */
export function setTempos(d: MidiData, uspqs: number[]): void {
  for (let i = 0; i < d.tempos.length; i++) d.tempos[i].uspq = uspqs[i];
  d.tempos[0].sec = 0;
  for (let i = 1; i < d.tempos.length; i++) {
    const p = d.tempos[i - 1];
    d.tempos[i].sec = p.sec + ((d.tempos[i].tick - p.tick) * p.uspq) / 1e6 / d.ppq;
  }
  refreshNotes(d);
}
