import { MidiData, Note, refreshNotes, secToTick, tickToSec } from "./midi.ts";
import { Change, Props, applyChange, applyChanges, propsOf } from "./history.ts";
import { T, FONT_DISPLAY, FONT_TEXT, paintPaper, setFont, diamond, renderScale, ink, isDark, paper } from "./theme.ts";

// 轨道材质色：低饱和的古典颜料。未播放是深墨，播放后提亮为同色相的重彩。
// 色相刻意避开香槟金（金只留给边框、选中音符与数据节点）。
const MATERIALS: { h: number; s: number }[] = [
  { h: 214, s: 15 }, // 青灰
  { h: 352, s: 30 }, // 绛红
  { h: 24, s: 20 }, // 褐
  { h: 158, s: 17 }, // 铜绿
  { h: 268, s: 19 }, // 紫檀
  { h: 20, s: 30 }, // 赭石
  { h: 190, s: 17 }, // 孔雀蓝
  { h: 78, s: 17 }, // 苔绿
  { h: 326, s: 19 }, // 玫瑰灰
  { h: 238, s: 15 }, // 靛青
  { h: 8, s: 27 }, // 茜红
  { h: 172, s: 17 }, // 铜青
];
const material = (i: number) => MATERIALS[Math.abs(i) % MATERIALS.length];
/** 多 MIDI 时按导入顺序取色：暖金—琥珀—赤铜一族，色相/饱和度错开，尽量相邻两个也分得清 */
const FILE_HUES: { h: number; s: number }[] = [
  { h: 46, s: 68 }, // 1 香槟金（默认）
  { h: 18, s: 62 }, // 2 橙红
  { h: 6, s: 56 },  // 3 金红
  { h: 33, s: 66 }, // 4 琥珀
  { h: 52, s: 58 }, // 5 浅金
  { h: 24, s: 52 }, // 6 砖橙
  { h: 40, s: 60 }, // 7 金橙
  { h: 58, s: 50 }, // 8 麦金
  { h: 12, s: 50 }, // 9 赭红
  { h: 0, s: 58 },  // 10 朱砂
  { h: 28, s: 42 }, // 11 青铜（略去饱和）
  { h: 340, s: 45 }, // 12 玫瑰木（偏紫的暖色）
];
/** 底部图例用的色块，与画布上的音符同色（按文件导入顺序） */
export const trackColorCss = (i: number, fileIndex = 0) => {
  void i;
  const p = FILE_HUES[Math.abs(fileIndex) % FILE_HUES.length];
  return `hsl(${p.h} ${p.s}% 63%)`;
};

// 颜色都做成 getter：切主题时 T/ink 变化要能反映到下一次绘制
const C = {
  get bg() { return T.paper; },
  get bgPerform() { return T.paper; },
  get panel() { return T.panel; },
  get panelDeep() { return T.panelDeep; },
  get rowBlack() { return ink(0.032); },
  get grid() { return ink(0.055); },
  get gridOctave() { return ink(0.105); },
  get beat() { return ink(0.06); },
  get bar() { return ink(0.17); },
  get text() { return T.ink42; },
  get accent() { return T.gold; },
  get ink() { return T.ink; },
};

const KEY_W = 72;
const OVERVIEW_H = 26;
const RULER_H = 32;
const VEL_H = 84;
const PERFORM_PAD = 40; // 演奏页每一页左右留白
const PERFORM_BARS = 4; // 一页 = 标尺上带数字的 4 个单位（4/4 拍时即 4 小节）
const BLACK = [false, true, false, true, false, false, true, false, true, false, true, false];
const NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const pitchName = (p: number) => NAMES[p % 12] + (Math.floor(p / 12) - 1);
const MIN_PPS = 2;
const MAX_PPS = 3000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function segmentHitsRect(x0: number, y0: number, x1: number, y1: number, left: number, top: number, right: number, bottom: number): boolean {
  const dx = x1 - x0;
  const dy = y1 - y0;
  let enter = 0;
  let leave = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [x0 - left, right - x0, y0 - top, bottom - y0];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return false;
      continue;
    }
    const r = q[i] / p[i];
    if (p[i] < 0) enter = Math.max(enter, r);
    else leave = Math.min(leave, r);
    if (enter > leave) return false;
  }
  return true;
}

export type Mode = "edit" | "perform";

export interface AudioWaveform {
  name: string;
  duration: number;
  peaks: Float32Array;
}

export interface View {
  t0: number; // 左边缘时间（秒）
  pps: number; // 每秒像素
  p0: number; // 顶端音高（浮点）
  ppp: number; // 每半音像素
}

export interface RollViewState {
  edit: View;
  perform: View;
  snapDiv: number;
}

export interface PerformanceOptions {
  showMidi: boolean;
  showMidiProgress: boolean;
  showAudio: boolean;
  showPlayhead: boolean;
  showChurchMode: boolean;
  showChord: boolean;
  showFifths: boolean;
  showRadar: boolean;
  showSpectrum: boolean;
  continuousLinear: boolean;
  snapProgress: boolean;
  displayBars: number;
  playheadRatio: number;
}

type Drag =
  | { kind: "add"; x: number; y: number; moved: boolean }
  | { kind: "erase"; x: number; y: number; changes: Change[]; removed: Set<Note> }
  | { kind: "pan"; x: number; y: number; t0: number; p0: number; moved: boolean; clearOnClick: boolean }
  | { kind: "overview-pan"; x: number; t0: number }
  | { kind: "overview-edge"; side: "left" | "right"; tFixed: number }
  | { kind: "marquee"; x0: number; y0: number; x1: number; y1: number; base: Set<Note>; hit: Note | null; moved: boolean }
  | { kind: "scrub"; x: number; pos0: number }
  | { kind: "line-position" }
  | { kind: "progress" }
  | {
      kind: "move" | "resize";
      x: number;
      y: number;
      grabbed: Note;
      sec0: number;
      endSec0: number;
      items: { note: Note; before: Props }[];
      moved: boolean;
      collapseOnUp: boolean;
      copying: boolean;
      copyBase: Note[] | null;
    }
  | { kind: "vel"; grabbed: Note; items: { note: Note; before: Props }[]; moved: boolean }
  /** 左侧琴键试听：按住期间保持发声，拖动可滑音 */
  | { kind: "key"; pitch: number };

export class PianoRoll {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  data: MidiData | null = null;
  private dirty = true;
  private w = 0;
  private h = 0;
  private dpr = 1;

  mode: Mode = "edit";
  clean = false;
  private views: Record<Mode, View> = {
    edit: { t0: 0, pps: 120, p0: 84, ppp: 14 },
    perform: { t0: 0, pps: 150, p0: 84, ppp: 14 },
  };
  private performInit = false;
  performanceOptions: PerformanceOptions = {
    showMidi: true, showMidiProgress: true, showAudio: true, showPlayhead: true,
    showChurchMode: false, showChord: true, showFifths: true, showRadar: true, showSpectrum: true,
    continuousLinear: false, snapProgress: true, displayBars: PERFORM_BARS, playheadRatio: 0.5,
  };
  private performWheelRemainder = 0;
  private performPageOffset = 0;
  private lastPerformPageIndex = -1;
  onPerformanceOptionsChange: (options: PerformanceOptions) => void = () => {};

  /** 点左侧琴键试听：按下/滑到新键时触发（velocity 由横向位置决定），松开走 onPreviewStop */
  onPreview: (pitch: number, velocity: number) => void = () => {};
  onPreviewStop: () => void = () => {};
  /** 新增音符时的短试听（固定时长，自己收尾） */
  onAudition: (pitch: number, velocity: number) => void = () => {};
  private pressedKey: number | null = null;

  /** 播放线位置（秒），由外部时钟写入 */
  playhead = 0;
  /** 和弦名（演奏页底部大字） */
  chordText = "";
  private inlineChord = false;
  /** 音频实际播放位置；MIDI 播放线到终点后仍可继续驱动波形颜色。 */
  audioPlayhead = 0;
  playing = false;

  selection = new Set<Note>();
  /** 吸附模式：0=关闭，-1=按拍（每拍拍头），4/8/16/32=对应分音符。音符与播放线共用 */
  snapDiv = 16;

  /** 钢琴卷帘页隐藏的轨道（按全局轨道下标）；null = 全部显示。演奏页始终显示全部 */
  private hiddenTrack: boolean[] | null = null;
  private lastVel = 100;
  private lastDurTick = 0;
  private clipboard: Note[] = [];
  private activeTrack = 0;

  /** 编辑已经应用到数据上，通知外部记入撤销栈 */
  onCommit: (changes: Change[]) => void = () => {};
  /** 用户在标尺上点击/拖动、或在演奏页拖动时请求跳转 */
  /** soft=true：播放中翻页对齐用的软跳转（不打断已在响的音） */
  onSeek: (t: number, soft?: boolean) => void = () => {};

  private mouse: { x: number; y: number } | null = null;
  private drag: Drag | null = null;
  private addClickReady = false;
  private colorCache = new Map<string, string>();
  /** 播放线当前覆盖的音符、刚离开播放线的音符（用于下沉/回弹） */
  private underPlayhead = new Set<Note>();
  private spring = new Map<Note, number>();
  private springWake = 0;
  private overviewCanvas = document.createElement("canvas");
  private overviewDirty = true;
  private overviewStats = { lo: 48, hi: 72, end: 0 };
  private audioWaveforms: AudioWaveform[] = [];
  /** MIDI 延时（秒）：音频波形整体左移这么多，MIDI 相对后移 */
  private midiDelay = 0;

  private midiProgressEnvelope = { version: -1, count: 0, duration: -1, values: new Float32Array(0) };
  /** 音符数据每次变化（编辑/撤销/导入/载入）都递增，用来让依赖音符的派生结果失效 */
  private dataVersion = 0;
  private churchCache = { version: -1, label: "" };
  /** 按「音高:起始/结束 tick」建索引，用来判断同音音符是否首尾相接（画分隔缝用） */
  private pitchStart = new Map<string, Note>();
  private pitchEnd = new Map<string, Note>();
  private pitchStartVersion = -1;
  /** 轨道 → 文件导入顺序（颜色用） */
  private trackFileIndex: number[] = [];
  private trackFileVersion = -1;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.bind();
    this.resize();
    const loop = () => {
      // 回弹动画期间保持重绘，音符落位后自动停下
      if (this.dirty || performance.now() < this.springWake) {
        this.dirty = false;
        this.draw();
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  // ---------- 布局 ----------
  private get v(): View {
    return this.views[this.mode];
  }
  private get keyW() {
    return this.mode === "edit" ? KEY_W : 0;
  }
  private get overviewH() {
    return this.mode === "edit" && !this.clean ? OVERVIEW_H : 0;
  }
  private get rulerH() {
    return this.mode === "edit" && !this.clean ? RULER_H : 0;
  }
  private get rollTop() {
    // 教会调式不再单独占一条 34px 的空白栏，而是画进右侧五度圈圆心（见 stats.setMode）
    return this.overviewH + this.rulerH + this.audioWaveHeight;
  }
  private get velH() {
    return this.mode === "edit" && !this.clean ? VEL_H : 0;
  }
  private get rollBottom() {
    return this.h - this.velH - this.performProgressHeight;
  }
  private get performProgressHeight() {
    return this.mode === "perform" && this.performanceOptions.showMidiProgress ? 30 : 0;
  }
  private get audioWaveHeight() {
    return this.mode === "perform" && this.performanceOptions.showAudio && this.audioWaveforms.length ? Math.min(140, Math.max(64, 84 * this.audioWaveforms.length)) : 0;
  }
  private get rollH() {
    return Math.max(this.rollBottom - this.rollTop - this.chordBandH, 50);
  }
  /** 没有右侧统计栏时，底部给和弦名预留一条带子：MIDI 内容整体上收，和弦居中写在文字下方 */
  private get chordBandH() {
    return this.mode === "perform" && this.inlineChord && this.performanceOptions.showChord ? 92 : 0;
  }

  setData(d: MidiData) {
    this.data = d;
    this.dataVersion++;
    this.colorCache.clear();
    this.selection.clear();
    this.overviewDirty = true;
    this.fitAll();
  }

  setPerformanceOptions(options: Partial<PerformanceOptions>) {
    const previous = this.performanceOptions;
    if (options.snapProgress !== undefined && options.snapProgress !== previous.snapProgress) this.performWheelRemainder = 0;
    // 切换连续滑动/分页时画面不跳：播放线保留在上一模式里的屏幕位置
    if (options.continuousLinear !== undefined && options.continuousLinear !== previous.continuousLinear && this.mode === "perform" && this.data) {
      const x0 = this.keyW + PERFORM_PAD;
      const x1 = this.w - PERFORM_PAD;
      options = { ...options, playheadRatio: clamp((this.xOf(this.playhead) - x0) / Math.max(x1 - x0, 1), 0, 1) };
    }
    this.performanceOptions = {
      showMidi: options.showMidi ?? previous.showMidi,
      showMidiProgress: options.showMidiProgress ?? previous.showMidiProgress,
      showAudio: options.showAudio ?? previous.showAudio,
      showPlayhead: options.showPlayhead ?? previous.showPlayhead,
      showChurchMode: options.showChurchMode ?? previous.showChurchMode,
    showSpectrum: options.showSpectrum ?? previous.showSpectrum,
      showChord: options.showChord ?? previous.showChord,
      showFifths: options.showFifths ?? previous.showFifths,
      showRadar: options.showRadar ?? previous.showRadar,
      continuousLinear: options.continuousLinear ?? previous.continuousLinear,
      snapProgress: options.snapProgress ?? previous.snapProgress,
      displayBars: options.displayBars ?? previous.displayBars,
      playheadRatio: options.playheadRatio ?? previous.playheadRatio,
    };
    this.performanceOptions.displayBars = clamp(Math.round(Number(this.performanceOptions.displayBars) || PERFORM_BARS), 1, 64);
    const ratio = Number(this.performanceOptions.playheadRatio);
    this.performanceOptions.playheadRatio = clamp(Number.isFinite(ratio) ? ratio : 0.5, 0, 1);
    const pageLayoutChanged = options.displayBars !== undefined && options.displayBars !== previous.displayBars
      || options.playheadRatio !== undefined && options.playheadRatio !== previous.playheadRatio
      || options.continuousLinear !== undefined && options.continuousLinear !== previous.continuousLinear;
    if (pageLayoutChanged && this.mode === "perform" && !this.performanceOptions.continuousLinear && this.data) {
      const length = this.performPageTicks();
      const start = Math.floor(secToTick(this.data, Math.max(this.playhead, 0)) / length) * length;
      const startSec = tickToSec(this.data, start);
      const endSec = tickToSec(this.data, start + length);
      this.performPageOffset = (this.playhead - startSec) / Math.max(endSec - startSec, 1e-6) - this.performanceOptions.playheadRatio;
    }
    this.invalidate();
  }

  /**
   * 起播前调用：固定分页下，如果播放线所在页与上次绘制的页不同（如播完后复位到第一页），
   * 先把播放线对齐到该页首个音，避免“先开始播放、下一帧再跳转”造成的重复起播（听感和画面都会顿一下）。
   */
  alignBeforePlay() {
    const d = this.data;
    if (!d || this.mode !== "perform" || this.performanceOptions.continuousLinear) return;
    const L = this.performPageTicks();
    const idx = Math.max(0, Math.floor(secToTick(d, Math.max(this.playhead, 0)) / L));
    if (idx !== this.lastPerformPageIndex) this.alignFixedModeToFirstNote(idx);
  }

  private alignFixedModeToFirstNote(pageIndex?: number) {
    const d = this.data;
    if (!d?.notes.length) return;
    const pageTicks = this.performPageTicks();
    const currentTick = Math.max(0, secToTick(d, this.playhead));
    const idx = pageIndex ?? Math.floor(currentTick / pageTicks);
    const pageStart = idx * pageTicks;
    const pageEnd = pageStart + pageTicks;
    const first = d.notes.find(n => n.channel !== 9 && n.startTick >= pageStart && n.startTick < pageEnd)
      ?? d.notes.find(n => n.channel !== 9 && n.startTick >= pageEnd)
      ?? d.notes.find(n => n.channel !== 9);
    if (!first) return;
    const targetPage = Math.floor(first.startTick / pageTicks);
    const startSec = tickToSec(d, targetPage * pageTicks);
    const endSec = tickToSec(d, (targetPage + 1) * pageTicks);
    this.performPageOffset = (first.start - startSec) / Math.max(endSec - startSec, 1e-6);
    this.lastPerformPageIndex = targetPage;
    // 播放中翻页时，如果只差几十毫秒，就不要真的跳转（跳转会让声音重新起播，比这点偏差更明显）
    if (this.playing && Math.abs(first.start - this.playhead) < 0.05) return;
    this.playhead = first.start;
    this.onSeek(first.start, this.playing);
  }

  private setPlayheadRatio(ratio: number) {
    const opts = this.performanceOptions;
    opts.playheadRatio = clamp(ratio, 0, 1);
    if (!opts.continuousLinear && this.data) {
      const d = this.data;
      const length = this.performPageTicks();
      const start = Math.floor(secToTick(d, Math.max(this.playhead, 0)) / length) * length;
      const startSec = tickToSec(d, start);
      const endSec = tickToSec(d, start + length);
      const span = Math.max(endSec - startSec, 1e-6);
      this.performPageOffset = (this.playhead - startSec) / span - opts.playheadRatio;
    }
    this.onPerformanceOptionsChange({ ...opts });
    this.invalidate();
  }

  /** 主题切换后：颜色缓存按主题失效，重绘一帧 */
  refreshTheme() {
    this.colorCache.clear();
    this.overviewDirty = true;
    this.invalidate();
  }

  setMidiDelay(seconds: number) {
    const next = Math.max(0, seconds);
    if (next === this.midiDelay) return;
    this.midiDelay = next;
    this.invalidate();
  }

  setAudioWaveforms(waves: AudioWaveform[]) {
    this.audioWaveforms = waves;
    if (this.mode === "perform") this.fitPerformPitch();
    this.invalidate();
  }

  getViewState(): RollViewState {
    return { edit: { ...this.views.edit }, perform: { ...this.views.perform }, snapDiv: this.snapDiv };
  }

  setViewState(state: Partial<RollViewState>) {
    for (const mode of ["edit", "perform"] as const) {
      const view = state[mode];
      if (!view) continue;
      const dest = this.views[mode];
      dest.t0 = Math.max(mode === "edit" ? 0 : -1e6, Number(view.t0) || 0);
      dest.pps = clamp(Number(view.pps) || dest.pps, MIN_PPS, MAX_PPS);
      dest.p0 = clamp(Number(view.p0) || dest.p0, 12, 140);
      dest.ppp = clamp(Number(view.ppp) || dest.ppp, 4, 60);
    }
    if (state.snapDiv !== undefined) this.snapDiv = Number(state.snapDiv);
    this.performInit = true;
    this.clampView();
    this.invalidate();
  }

  /** 两个页面的视图都重置到“看完整首曲子” */
  fitAll() {
    const m = this.mode;
    this.performInit = false;
    this.mode = "edit";
    this.fit();
    this.mode = "perform";
    this.fit();
    this.mode = m;
    this.invalidate();
  }

  /**
   * 速度改变使全部时间（秒）统一乘以 k。反向缩放 pps 并同比平移 t0，
   * 这样画面上所有音符的位置纹丝不动，变的只是播放线的移动速度。
   */
  rescaleTime(k: number) {
    if (!(k > 0) || k === 1) return;
    for (const v of Object.values(this.views)) {
      v.pps /= k;
      v.t0 *= k;
    }
    this.overviewDirty = true;
    this.invalidate();
  }

  /** 设置要隐藏的轨道；被隐藏音符同时从选择集里移除 */
  setHiddenTracks(hidden: boolean[] | null) {
    this.hiddenTrack = hidden && hidden.some(Boolean) ? hidden : null;
    if (this.hiddenTrack) for (const n of [...this.selection]) if (this.hiddenTrack[n.track]) this.selection.delete(n);
    this.overviewDirty = true;
    this.invalidate();
  }

  private isShown(n: Note): boolean {
    return this.mode !== "edit" || !this.hiddenTrack || !this.hiddenTrack[n.track];
  }

  /** 当前显示的音符的音高范围与结束时间（无音符时给默认值） */
  private shownStats() {
    const d = this.data!;
    let lo = 127;
    let hi = 0;
    let end = 0;
    let any = false;
    for (const n of d.notes) {
      if (!this.isShown(n)) continue;
      any = true;
      if (n.pitch < lo) lo = n.pitch;
      if (n.pitch > hi) hi = n.pitch;
      if (n.start + n.dur > end) end = n.start + n.dur;
    }
    return any ? { lo, hi, end } : { lo: 48, hi: 72, end: 0 };
  }

  setMode(m: Mode) {
    if (m === this.mode) return;
    this.mode = m;
    this.drag = null;
    if (m === "perform") {
      this.fitPerformPitch();
      if (!this.performanceOptions.continuousLinear) this.alignFixedModeToFirstNote();
    }
    this.updateCursor();
    this.invalidate();
  }

  setClean(on: boolean) {
    this.clean = on;
    this.updateCursor();
    this.invalidate();
  }

  /** 和弦名（演奏页；统计面板可见时由 stats 画，不可见时由本画布左下角画） */
  setChord(text: string) {
    if (text === this.chordText) return;
    this.chordText = text;
    this.invalidate();
  }

  /** 统计面板隐藏时把和弦名画在卷帘左下角 */
  setInlineChord(on: boolean) {
    if (on === this.inlineChord) return;
    this.inlineChord = on;
    this.invalidate();
  }

  /** 是否还有下沉/回弹动画没收尾（录制收尾「等动态静止」用） */
  isAnimating(): boolean {
    return this.spring.size > 0 || performance.now() < this.springWake;
  }

  invalidate() {
    this.dirty = true;
  }

  /** 编辑页：缩放到看完整首曲子；演奏页：重置音高范围 */
  fit() {
    const d = this.data;
    if (!d) return;
    if (this.mode === "perform") {
      this.performInit = false;
      this.fitPerformPitch();
      return;
    }
    const v = this.v;
    const st = this.shownStats();
    v.pps = clamp((this.w - this.keyW - 40) / Math.max(st.end, 1), MIN_PPS, MAX_PPS);
    v.t0 = 0;
    const lo = Math.max(st.lo - 2, 0);
    const hi = Math.min(st.hi + 3, 127);
    v.ppp = clamp(this.rollH / (hi - lo + 1), 5, 40);
    v.p0 = hi + 1 + (this.rollH / v.ppp - (hi - lo + 1)) / 2;
    this.clampView();
    this.invalidate();
  }

  private fitPerformPitch() {
    const d = this.data;
    const v = this.views.perform;
    if (!this.performInit) {
      v.pps = clamp(this.w / 7, MIN_PPS, MAX_PPS); // fallback until a page/window is laid out
      this.performInit = true;
    }
    if (!d) return;
    const st = this.shownStats();
    const lo = Math.max(st.lo - 3, 0);
    const hi = Math.min(st.hi + 4, 127);
    v.ppp = clamp(this.rollH / (hi - lo + 1), 5, 48);
    v.p0 = hi + 1 + (this.rollH / v.ppp - (hi - lo + 1)) / 2;
  }

  // ---------- 选择与编辑（公开方法，快捷键调用） ----------
  selectAll() {
    if (!this.data) return;
    this.selection = new Set(this.data.notes.filter((n) => this.isShown(n)));
    this.invalidate();
  }

  clearSelection() {
    this.selection.clear();
    this.invalidate();
  }

  quantizeSelected() {
    const d = this.data;
    if (!d || this.mode !== "edit" || !this.selection.size) return;
    const step = this.snapTicks();
    if (step <= 1) return;
    const changes: Change[] = [];
    for (const note of this.selection) {
      const before = propsOf(note);
      const startTick = Math.max(0, Math.round(before.startTick / step) * step);
      const endTick = Math.max(startTick + 1, Math.round((before.startTick + before.durTick) / step) * step);
      const after = { ...before, startTick, durTick: endTick - startTick };
      if (after.startTick !== before.startTick || after.durTick !== before.durTick) changes.push({ note, before, after });
    }
    if (!changes.length) return;
    applyChanges(d, changes, "redo");
    refreshNotes(d);
    if (changes.length === 1) this.lastDurTick = changes[0].note.durTick;
    this.commit(changes);
  }

  editSelectedNote(field: "pitch" | "start" | "dur" | "vel", value: number) {
    const d = this.data;
    if (!d || this.mode !== "edit" || this.selection.size !== 1 || !Number.isFinite(value)) return;
    const note = this.selection.values().next().value as Note;
    const before = propsOf(note);
    const after = { ...before };
    if (field === "pitch") after.pitch = clamp(Math.round(value), 0, 127);
    else if (field === "vel") after.vel = clamp(Math.round(value), 1, 127);
    else if (field === "start") after.startTick = Math.max(0, Math.round(secToTick(d, Math.max(0, value))));
    else {
      const endTick = secToTick(d, Math.max(0, note.start + Math.max(value, 0.001)));
      after.durTick = Math.max(1, Math.round(endTick) - before.startTick);
    }
    if (after.pitch === before.pitch && after.vel === before.vel && after.startTick === before.startTick && after.durTick === before.durTick) return;
    const change: Change = { note, before, after };
    applyChange(d, change, "redo");
    refreshNotes(d);
    if (field === "dur") this.lastDurTick = note.durTick;
    this.commit([change]);
  }

  /** 框内（与框相交）的音符 = 按下时的选择 ∪ 框内音符 */
  private marqueeSelect(d: Extract<Drag, { kind: "marquee" }>) {
    const v = this.v;
    const xa = Math.min(d.x0, d.x1);
    const xb = Math.max(d.x0, d.x1);
    const ya = Math.min(d.y0, d.y1);
    const yb = Math.max(d.y0, d.y1);
    const sel = new Set(d.base);
    this.eachVisible(v.t0 + (xa - this.keyW) / v.pps, v.t0 + (xb - this.keyW) / v.pps, (n) => {
      const x = this.xOf(n.start);
      const w = Math.max(n.dur * v.pps, 1.5);
      const y = this.yTop(n.pitch);
      if (x <= xb && x + w >= xa && y <= yb && y + v.ppp >= ya) sel.add(n);
    });
    this.selection = sel;
  }

  /**
   * 复制所选音符，整体接在所选音符的最末尾：新一组的起点 = 原选择区段的终点，
   * 即整体向后平移“选择区段的长度”。复制出的音符成为新的选择，可连续按出一串。一步撤销。
   */
  duplicateSelected() {
    const d = this.data;
    if (!d || !this.selection.size) return;
    let lo = Infinity;
    let hi = -Infinity;
    for (const n of this.selection) {
      lo = Math.min(lo, n.startTick);
      hi = Math.max(hi, n.startTick + n.durTick);
    }
    const dt = Math.max(1, hi - lo);
    const changes: Change[] = [];
    const created: Note[] = [];
    for (const n of this.selection) {
      const c: Note = { ...n, startTick: n.startTick + dt };
      created.push(c);
      changes.push({ note: c, before: null, after: propsOf(c) });
    }
    applyChanges(d, changes, "redo");
    refreshNotes(d);
    this.selection = new Set(created);
    this.commit(changes);
  }

  deleteSelected() {
    const d = this.data;
    if (!d || !this.selection.size) return;
    const changes: Change[] = [...this.selection].map((n) => ({ note: n, before: propsOf(n), after: null }));
    applyChanges(d, changes, "redo");
    refreshNotes(d);
    this.selection.clear();
    this.commit(changes);
  }

  copySelected() {
    if (!this.selection.size) return;
    this.clipboard = [...this.selection].map((n) => ({ ...n }));
  }

  cutSelected() {
    if (!this.selection.size) return;
    this.copySelected();
    this.deleteSelected();
  }

  pasteAtPlayhead() {
    const d = this.data;
    if (!d || !this.clipboard.length) return;
    const firstTick = Math.min(...this.clipboard.map((n) => n.startTick));
    const anchorTick = Math.max(0, secToTick(d, Math.max(0, this.playhead)));
    const changes: Change[] = this.clipboard.map((source) => {
      const note: Note = { ...source, startTick: Math.max(0, Math.round(anchorTick + source.startTick - firstTick)) };
      return { note, before: null, after: propsOf(note) };
    });
    applyChanges(d, changes, "redo");
    refreshNotes(d);
    this.selection = new Set(changes.map((change) => change.note));
    this.commit(changes);
  }

  /** 撤销/重做之后调用：清掉已不存在的选中项并重绘 */
  afterExternalChange() {
    const d = this.data;
    this.dataVersion++;
    if (d) {
      const all = new Set(d.notes);
      for (const n of [...this.selection]) if (!all.has(n) || !this.isShown(n)) this.selection.delete(n);
    }
    this.overviewDirty = true;
    this.invalidate();
  }

  private commit(changes: Change[]) {
    if (!changes.length) return;
    this.overviewDirty = true;
    this.dataVersion++;
    this.onCommit(changes);
    this.invalidate();
  }

  /** 当前吸附单位（tick）；吸附关闭或按住 Alt 时为 1 */
  private snapTicks(ignore = false): number {
    const d = this.data;
    if (!d || !this.snapDiv || ignore) return 1;
    // BEAT：只吸附小节线（标尺上标了数字的线），中间的拍线不吸附
    if (this.snapDiv < 0) {
      const ts = d.timeSigs[0];
      return Math.max(1, Math.round((d.ppq * 4 * ts.num) / ts.den));
    }
    return Math.max(1, Math.round((d.ppq * 4) / this.snapDiv));
  }

  /** 把 x 坐标换算成时间并按吸附设置对齐，然后请求跳转（播放线吸附） */
  private seekAtX(x: number, alt: boolean) {
    const d = this.data;
    const v = this.v;
    let t = Math.max(0, v.t0 + (x - this.keyW) / v.pps);
    const snap = this.snapTicks(alt);
    if (d && snap > 1) t = tickToSec(d, Math.round(secToTick(d, t) / snap) * snap);
    this.onSeek(t);
  }

  /** 演奏页底部力度概览条：按横向位置换算成时间并跳转 */
  private seekFromProgress(x: number) {
    const d = this.data;
    // 概览条画的是 MIDI 时间轴（0 ~ endSec），映射必须用同一个终点；
    // 之前用「MIDI 与音频取较长者」，有音频轨时越往右偏差越大
    const end = Math.max(d?.endSec ?? 0, 0);
    if (end <= 0) return;
    const left = this.keyW + PERFORM_PAD;
    const right = this.w - PERFORM_PAD;
    // 和 drawMidiProgress 一样，右侧留出时长文字的位置；否则越靠右点偏差越大
    const labelWidth = 96;
    const barsRight = Math.max(left + 1, right - labelWidth);
    if (barsRight - left < 48) return;
    const ratio = clamp((x - left) / (barsRight - left), 0, 1);
    this.onSeek(ratio * end);
  }

  /** 演奏页滚轮调进度；吸附模式累计小数位移，直到跨过当前 SNAP 网格。 */
  private adjustPerformProgress(wheelDelta: number, boosted: boolean) {
    if (!wheelDelta) return;
    const d = this.data;
    const end = Math.max(d?.endSec ?? 0, ...this.audioWaveforms.map((wave) => wave.duration));
    if (end <= 0) return;
    const deltaSeconds = wheelDelta * (boosted ? 0.003 : 0.0006);
    if (!this.performanceOptions.snapProgress || !d) {
      this.performWheelRemainder = 0;
      this.onSeek(clamp(this.playhead + deltaSeconds, 0, end));
      return;
    }
    this.performWheelRemainder += deltaSeconds;
    let target = this.playhead + this.performWheelRemainder;
    const step = this.snapTicks();
    if (step > 1) target = tickToSec(d, Math.round(secToTick(d, target) / step) * step);
    target = clamp(target, 0, end);
    const movement = target - this.playhead;
    if (Math.abs(movement) < 1e-6) {
      if (target <= 0 || target >= end) this.performWheelRemainder = 0;
      return;
    }
    this.performWheelRemainder -= movement;
    if (target <= 0 || target >= end) this.performWheelRemainder = 0;
    this.onSeek(target);
  }

  /** 演奏页一页的 tick 长度：4 个小节（小节长度取第一个拍号） */
  private performPageTicks(): number {
    const d = this.data;
    if (!d) return 480 * 4 * this.performanceOptions.displayBars;
    const ts = d.timeSigs[0] ?? { num: 4, den: 4 };
    return Math.max(1, Math.round((d.ppq * 4 * ts.num) / ts.den)) * this.performanceOptions.displayBars;
  }

  // ---------- 交互 ----------
  private bind() {
    const cv = this.canvas;

    cv.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const rect = cv.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const v = this.v;
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? this.h : 1;
        const f = Math.exp(-delta * unit * 0.0015);

        if (this.mode === "perform") {
          this.adjustPerformProgress(delta * unit, e.ctrlKey);
          this.invalidate();
          return;
        } else if (e.ctrlKey && e.shiftKey) {
          // 修饰键优先于总览栏命中检测，Ctrl+Shift+滚轮始终纵向缩放音高。
          const pm = v.p0 - (my - this.rollTop) / v.ppp;
          v.ppp = clamp(v.ppp * f, 4, 60);
          v.p0 = pm + (my - this.rollTop) / v.ppp;
        } else if (this.inOverview(mx, my)) {
          const box = this.overviewBox();
          if (box) {
            const span = box.ow / v.pps;
            if (e.ctrlKey) {
              const tAnchor = clamp(((mx - KEY_W) / box.ow) * box.totalEnd, 0, box.totalEnd);
              const ratio = clamp((tAnchor - v.t0) / span, 0, 1);
              v.pps = clamp(v.pps * f, MIN_PPS, MAX_PPS);
              const newSpan = box.ow / v.pps;
              v.t0 = clamp(tAnchor - ratio * newSpan, 0, Math.max(0, box.totalEnd - newSpan));
            } else {
              const maxT0 = Math.max(0, box.totalEnd - span);
              v.t0 = clamp(v.t0 + delta * unit * (box.totalEnd / box.ow) * 0.6, 0, maxT0);
            }
          }
        } else if (e.ctrlKey) {
          const tm = v.t0 + (mx - this.keyW) / v.pps;
          v.pps = clamp(v.pps * f, MIN_PPS, MAX_PPS);
          v.t0 = tm - (mx - this.keyW) / v.pps;
        } else if (e.shiftKey) {
          v.t0 += (delta * unit) / v.pps;
        } else {
          v.p0 -= (delta * unit) / v.ppp;
        }
        this.clampView();
        this.invalidate();
      },
      { passive: false },
    );

    cv.addEventListener("pointerdown", (e) => this.onDown(e));
    cv.addEventListener("contextmenu", (e) => {
      const { x, y } = this.local(e);
      if (this.mode === "perform" || this.inRoll(x, y)) e.preventDefault();
    });
    cv.addEventListener("pointermove", (e) => this.onMove(e));
    cv.addEventListener("pointerup", () => this.onUp());
    cv.addEventListener("pointercancel", () => {
      if (this.drag?.kind === "erase") {
        this.onUp();
        return;
      }
      this.releaseKey();
      this.drag = null;
      this.addClickReady = false;
      this.invalidate();
    });
    cv.addEventListener("pointerleave", () => {
      if (!this.drag) {
        this.mouse = null;
        this.invalidate();
      }
    });
    cv.addEventListener("click", (e) => {
      if (!this.addClickReady) return;
      this.addClickReady = false;
      if (e.detail !== 1 || this.mode !== "edit") return;
      const { x, y } = this.local(e);
      if (!this.inRoll(x, y) || this.hitNote(x, y)) return;
      this.addNoteAt(x, y, e.altKey);
    });
  }

  private local(e: MouseEvent) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  private inOverview(x: number, y: number) {
    return this.overviewH > 0 && x >= this.keyW && y >= 0 && y < this.overviewH;
  }

  private inRoll(x: number, y: number) {
    return x >= this.keyW && y >= this.rollTop && y < this.rollBottom;
  }

  /** 左侧琴键命中：返回音高（黑键只占左侧 60% 宽，点到它右边按相邻白键算） */
  private pitchAtKey(x: number, y: number): number | null {
    if (this.mode !== "edit" || x < 0 || x >= KEY_W || y < this.rollTop || y >= this.rollBottom) return null;
    const v = this.v;
    let p = clamp(Math.floor(v.p0 - 1 - (y - this.rollTop) / v.ppp), 0, 127);
    if (BLACK[p % 12] && x > KEY_W * 0.6) {
      for (const d of [1, -1, 2, -2]) {
        const q = p + d;
        if (q >= 0 && q <= 127 && !BLACK[q % 12]) {
          p = q;
          break;
        }
      }
    }
    return p;
  }

  /** 琴键上的力度：左端最轻、右端 127。黑键只有白键 60% 长，按它自己的长度换算 */
  private keyVelocity(x: number, pitch: number): number {
    const span = Math.max(8, BLACK[pitch % 12] ? KEY_W * 0.6 : KEY_W - 1);
    return Math.round(clamp(28 + (x / span) * 99, 1, 127));
  }

  private releaseKey() {
    if (this.pressedKey === null) return;
    this.pressedKey = null;
    this.onPreviewStop();
    this.invalidate();
  }

  private onDown(e: PointerEvent) {
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    this.addClickReady = false;
    const { x, y } = this.local(e);
    const v = this.v;

    if (this.mode === "perform") {
      // 底部力度概览条：点哪里就跳到哪里，按住可以拖着擦
      if (e.button === 0 && this.performanceOptions.showMidiProgress && y >= this.rollBottom - 2) {
        this.canvas.setPointerCapture(e.pointerId);
        this.drag = { kind: "progress" };
        this.seekFromProgress(x);
        return;
      }
      if (e.button === 0 && this.performanceOptions.showPlayhead && Math.abs(x - this.xOf(this.playhead)) <= 7) {
        this.canvas.setPointerCapture(e.pointerId);
        this.drag = { kind: "line-position" };
        const px0 = this.keyW + PERFORM_PAD;
        this.setPlayheadRatio((x - px0) / Math.max(this.w - PERFORM_PAD - px0, 1));
      }
      return;
    }

    this.canvas.setPointerCapture(e.pointerId);

    if (e.button === 2) {
      if (this.mode !== "edit" || !this.inRoll(x, y)) return;
      const drag: Extract<Drag, { kind: "erase" }> = { kind: "erase", x, y, changes: [], removed: new Set() };
      this.drag = drag;
      this.eraseAlong(x, y, x, y, drag);
      return;
    }

    // 中键：任意位置平移
    if (e.button === 1) {
      this.drag = { kind: "pan", x, y, t0: v.t0, p0: v.p0, moved: false, clearOnClick: false };
      return;
    }
    // 轨道总览：快速移位 / 边缘缩放
    if (this.inOverview(x, y)) {
      const box = this.overviewBox();
      if (!box) return;
      const span = box.ow / v.pps;
      if (box.x1 - box.x0 >= 22) {
        if (Math.abs(x - box.x0) <= 5) {
          this.drag = { kind: "overview-edge", side: "left", tFixed: clamp(v.t0 + span, box.ow / MAX_PPS, box.totalEnd) };
          return;
        }
        if (Math.abs(x - box.x1) <= 5) {
          this.drag = { kind: "overview-edge", side: "right", tFixed: clamp(v.t0, 0, Math.max(0, box.totalEnd - box.ow / MAX_PPS)) };
          return;
        }
      }
      if (x < box.x0 || x > box.x1) {
        const tClick = ((x - KEY_W) / box.ow) * box.totalEnd;
        v.t0 = clamp(tClick - span / 2, 0, Math.max(0, box.totalEnd - span));
        this.invalidate();
      }
      this.drag = { kind: "overview-pan", x, t0: v.t0 };
      this.updateCursor();
      return;
    }
    // 标尺：跳转
    if (this.rulerH && y >= this.overviewH && y < this.rollTop && x >= this.keyW) {
      this.drag = { kind: "scrub", x, pos0: 0 };
      this.seekAtX(x, e.altKey);
      return;
    }
    // 力度栏
    if (this.velH && y >= this.rollBottom) {
      const n = this.hitVel(x, y);
      if (n) {
        if (!this.selection.has(n)) this.selection = new Set([n]);
        this.activeTrack = n.track;
        const items = [...this.selection].map((note) => ({ note, before: propsOf(note) }));
        this.drag = { kind: "vel", grabbed: n, items, moved: false };
        this.setVelFromY(this.drag, y);
        this.invalidate();
      }
      return;
    }
    if (!this.inRoll(x, y)) {
      // 左侧琴键：按下即试听，越靠右力度越大
      if (e.button === 0) {
        const pitch = this.pitchAtKey(x, y);
        if (pitch !== null) {
          this.drag = { kind: "key", pitch };
          this.pressedKey = pitch;
          this.onPreview(pitch, this.keyVelocity(x, pitch));
          this.invalidate();
        }
      }
      return;
    }

    const hit = this.hitNote(x, y);
    // Ctrl + 左键空白处：框选（追加选择）；Shift 仍用于复制音符
    if (e.ctrlKey && !hit) {
      this.drag = { kind: "marquee", x0: x, y0: y, x1: x, y1: y, base: new Set(this.selection), hit: null, moved: false };
      return;
    }
    if (hit) {
      const n = hit.note;
      this.activeTrack = n.track;
      const wasSel = this.selection.has(n);
      // 选中的音符试听一声（选中谁就发谁）
      if (!wasSel || this.selection.size === 1) this.onAudition(n.pitch, n.vel);
      const copying = e.shiftKey;
      const copyBase = copying ? [...this.selection] : null;
      if (!wasSel) this.selection = new Set([n]);
      const sources = copying && !wasSel ? [n] : [...this.selection];
      const items = copying
        ? sources.map((source) => {
            const note = { ...source };
            return { note, before: propsOf(note) };
          })
        : sources.map((note) => ({ note, before: propsOf(note) }));
      const d = this.data!;
      const grabbed = copying ? items[sources.indexOf(n)].note : n;
      if (copying) {
        for (const it of items) d.notes.push(it.note);
        refreshNotes(d);
        this.selection = new Set(items.map((it) => it.note));
      }
      this.drag = {
        kind: copying ? "move" : hit.edge ? "resize" : "move",
        x,
        y,
        grabbed,
        sec0: tickToSec(d, n.startTick),
        endSec0: tickToSec(d, n.startTick + n.durTick),
        items,
        moved: false,
        collapseOnUp: !copying && wasSel && this.selection.size > 1,
        copying,
        copyBase,
      };
      this.invalidate();
      return;
    }
    this.drag = { kind: "add", x, y, moved: false };
  }

  private onMove(e: PointerEvent) {
    const { x, y } = this.local(e);
    this.mouse = { x, y };
    const d = this.drag;
    const v = this.v;
    if (!d) {
      this.updateCursor();
      this.invalidate();
      return;
    }
    if (d.kind === "progress") {
      this.seekFromProgress(x);
      return;
    }
    if (d.kind === "key") {
      // 按住琴键时上下滑动换音高（像在键盘上滑奏）；拖出琴键区仍保持发声，松手才收
      const kx = Math.min(x, KEY_W - 1);
      const pitch = this.pitchAtKey(kx, y);
      if (pitch !== null && pitch !== this.pressedKey) {
        this.pressedKey = pitch;
        this.onPreview(pitch, this.keyVelocity(kx, pitch));
        this.invalidate();
      }
      return;
    }
    if (d.kind === "add") {
      if (Math.abs(x - d.x) + Math.abs(y - d.y) > 3) d.moved = true;
    } else if (d.kind === "erase") {
      this.eraseAlong(d.x, d.y, x, y, d);
      d.x = x;
      d.y = y;
    } else if (d.kind === "pan") {
      if (Math.abs(x - d.x) + Math.abs(y - d.y) > 3) d.moved = true;
      v.t0 = d.t0 - (x - d.x) / v.pps;
      v.p0 = d.p0 + (y - d.y) / v.ppp;
      this.clampView();
    } else if (d.kind === "overview-pan") {
      const box = this.overviewBox();
      if (box) {
        const dt = ((x - d.x) / box.ow) * box.totalEnd;
        const span = box.ow / v.pps;
        v.t0 = clamp(d.t0 + dt, 0, Math.max(0, box.totalEnd - span));
      }
    } else if (d.kind === "overview-edge") {
      const box = this.overviewBox();
      if (box) {
        const tMouse = clamp(((x - KEY_W) / box.ow) * box.totalEnd, 0, box.totalEnd);
        const minSpan = box.ow / MAX_PPS;
        if (d.side === "left") {
          const newT0 = clamp(tMouse, 0, Math.max(0, d.tFixed - minSpan));
          v.pps = clamp(box.ow / Math.max(d.tFixed - newT0, 1e-4), MIN_PPS, MAX_PPS);
          v.t0 = d.tFixed - box.ow / v.pps;
        } else {
          const newEnd = clamp(tMouse, Math.min(box.totalEnd, d.tFixed + minSpan), box.totalEnd);
          v.pps = clamp(box.ow / Math.max(newEnd - d.tFixed, 1e-4), MIN_PPS, MAX_PPS);
          v.t0 = d.tFixed;
        }
      }
    } else if (d.kind === "line-position") {
      const px0 = this.keyW + PERFORM_PAD;
      this.setPlayheadRatio((x - px0) / Math.max(this.w - PERFORM_PAD - px0, 1));
    } else if (d.kind === "scrub") {
      this.seekAtX(x, e.altKey);
    } else if (d.kind === "marquee") {
      d.x1 = clamp(x, this.keyW, this.w);
      d.y1 = clamp(y, this.rollTop, this.rollBottom);
      if (Math.abs(d.x1 - d.x0) + Math.abs(d.y1 - d.y0) > 3) d.moved = true;
      if (d.moved) this.marqueeSelect(d);
    } else if (d.kind === "vel") {
      this.setVelFromY(d, y);
    } else if (this.data) {
      this.dragNotes(d, x, y, e.altKey);
    }
    this.invalidate();
  }

  private onUp() {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    if (d.kind === "key") {
      this.releaseKey();
      return;
    }
    if (d.kind === "add") {
      this.addClickReady = !d.moved;
    } else if (d.kind === "erase") {
      this.commit(d.changes);
    } else if (d.kind === "pan") {
      if (!d.moved && d.clearOnClick && this.selection.size) this.selection.clear();
    } else if (d.kind === "marquee") {
      if (!d.moved && d.hit) {
        if (this.selection.has(d.hit)) this.selection.delete(d.hit);
        else {
          this.selection.add(d.hit);
          this.activeTrack = d.hit.track;
        }
      }
    } else if (d.kind === "move" || d.kind === "resize" || d.kind === "vel") {
      const changes: Change[] = [];
      for (const it of d.items) {
        const after = propsOf(it.note);
        const b = it.before;
        if (d.kind !== "vel" && it.note === d.grabbed) this.lastDurTick = it.note.durTick;
        if (d.kind !== "vel" && d.copying) {
          if (d.moved) changes.push({ note: it.note, before: null, after });
          else {
            const i = this.data!.notes.indexOf(it.note);
            if (i >= 0) this.data!.notes.splice(i, 1); // indexOf 为 -1 时 splice 会误删最后一个音符
          }
        } else if (after.pitch !== b.pitch || after.vel !== b.vel || after.startTick !== b.startTick || after.durTick !== b.durTick) {
          changes.push({ note: it.note, before: b, after });
        }
      }
      if (d.kind !== "vel" && d.copying && !d.moved) {
        refreshNotes(this.data!);
        this.selection = new Set(d.copyBase ?? []);
        if (this.selection.has(d.grabbed)) this.selection.delete(d.grabbed);
        else this.selection.add(d.grabbed);
      }
      if (d.kind !== "vel" && !d.moved && d.collapseOnUp) this.selection = new Set([d.grabbed]);
      this.commit(changes);
    }
    this.updateCursor();
    this.invalidate();
  }

  private addNoteAt(x: number, y: number, alt: boolean) {
    const d = this.data;
    if (!d || this.mode !== "edit") return;
    if (!this.inRoll(x, y) || this.hitNote(x, y)) return;
    const v = this.v;
    const snap = this.snapTicks(alt);
    const raw = secToTick(d, v.t0 + (x - this.keyW) / v.pps);
    const startTick = Math.max(0, snap > 1 ? Math.floor(raw / snap) * snap : Math.round(raw));
    const pitch = clamp(Math.floor(v.p0 - (y - this.rollTop) / v.ppp), 0, 127);
    let track = this.trackForNew();
    if (track < 0) {
      track = d.tracks.length;
      d.tracks.push({ name: `Track ${track + 1}`, channels: [0], noteCount: 0, fileId: -1 });
      this.activeTrack = track;
    }
    const note: Note = {
      track,
      channel: d.tracks[track]?.channels[0] ?? 0,
      pitch,
      vel: this.lastVel,
      start: 0,
      dur: 0,
      startTick,
      durTick: Math.max(1, this.lastDurTick || Math.round(d.ppq / 4)),
    };
    const change: Change = { note, before: null, after: propsOf(note) };
    applyChange(d, change, "redo");
    refreshNotes(d);
    this.lastDurTick = note.durTick;
    this.selection = new Set([note]);
    this.commit([change]);
    this.onAudition(note.pitch, note.vel); // 新增音符时给一声短试听
  }

  private eraseAlong(x0: number, y0: number, x1: number, y1: number, drag: Extract<Drag, { kind: "erase" }>) {
    const data = this.data;
    if (!data) return;
    const v = this.v;
    const t0 = Math.max(0, v.t0 + (Math.min(x0, x1) - this.keyW) / v.pps);
    const t1 = Math.max(t0, v.t0 + (Math.max(x0, x1) - this.keyW) / v.pps);
    const hits: Note[] = [];
    this.eachVisible(t0, t1, (note) => {
      if (drag.removed.has(note)) return;
      const left = this.xOf(note.start) - 2;
      const right = left + Math.max(note.dur * v.pps - 1, 1.5) + 4;
      const top = this.yTop(note.pitch) - 2;
      const bottom = top + Math.max(v.ppp - 1, 1) + 4;
      if (segmentHitsRect(x0, y0, x1, y1, left, top, right, bottom)) hits.push(note);
    });
    for (const note of hits) {
      const change: Change = { note, before: propsOf(note), after: null };
      drag.changes.push(change);
      drag.removed.add(note);
      applyChange(data, change, "redo");
      this.selection.delete(note);
    }
    if (hits.length) {
      refreshNotes(data);
      this.overviewDirty = true;
      this.invalidate();
    }
  }

  /** 新增音符落在哪条轨道：优先当前活动轨道，其次第一条可见轨道；没有则 -1 */
  private trackForNew(): number {
    const d = this.data!;
    const ok = (i: number) => i < d.tracks.length && !(this.hiddenTrack && this.hiddenTrack[i]);
    if (ok(this.activeTrack)) return this.activeTrack;
    for (let i = 0; i < d.tracks.length; i++) if (ok(i)) return i;
    return -1;
  }

  private dragNotes(d: Extract<Drag, { kind: "move" | "resize" }>, mx: number, my: number, alt: boolean) {
    const data = this.data!;
    const v = this.v;
    const dx = mx - d.x;
    if (!d.moved && Math.abs(dx) + Math.abs(my - d.y) < 3) return;
    d.moved = true;
    const snap = this.snapTicks(alt);
    const g0 = d.items.find((i) => i.note === d.grabbed)!.before;

    if (d.kind === "move") {
      const raw = secToTick(data, d.sec0 + dx / v.pps);
      const snapped = snap > 1 ? Math.round(raw / snap) * snap : Math.round(raw);
      let dt = snapped - g0.startTick;
      let dp = Math.round((d.y - my) / v.ppp);
      let minStart = Infinity;
      let minP = 127;
      let maxP = 0;
      for (const it of d.items) {
        minStart = Math.min(minStart, it.before.startTick);
        minP = Math.min(minP, it.before.pitch);
        maxP = Math.max(maxP, it.before.pitch);
      }
      dt = Math.max(dt, -minStart);
      dp = clamp(dp, -minP, 127 - maxP);
      for (const it of d.items) {
        it.note.startTick = it.before.startTick + dt;
        it.note.pitch = it.before.pitch + dp;
      }
    } else {
      const raw = secToTick(data, d.endSec0 + dx / v.pps);
      const snapped = snap > 1 ? Math.round(raw / snap) * snap : Math.round(raw);
      const delta = snapped - (g0.startTick + g0.durTick);
      const minDur = snap > 1 ? snap : 1;
      for (const it of d.items) it.note.durTick = Math.max(minDur, it.before.durTick + delta);
    }
    refreshNotes(data);
    this.overviewDirty = true;
  }

  // ---------- 力度栏 ----------
  private velGeom() {
    const top = this.h - this.velH + 22;
    const bottom = this.h - 7;
    return { top, bottom, hgt: bottom - top };
  }

  private setVelFromY(d: Extract<Drag, { kind: "vel" }>, y: number) {
    const g = this.velGeom();
    const val = clamp(Math.round(((g.bottom - y) / g.hgt) * 127), 1, 127);
    const dv = val - d.items.find((i) => i.note === d.grabbed)!.before.vel;
    for (const it of d.items) it.note.vel = clamp(it.before.vel + dv, 1, 127);
    this.lastVel = d.grabbed.vel;
    d.moved = true;
  }

  private hitVel(mx: number, my: number): Note | null {
    const d = this.data;
    if (!d) return null;
    const v = this.v;
    const g = this.velGeom();
    const tol = 5;
    const t = v.t0 + (mx - this.keyW) / v.pps;
    let best: Note | null = null;
    let bestScore = Infinity;
    this.eachVisible(t - tol / v.pps, t + tol / v.pps, (n) => {
      if (Math.abs(this.xOf(n.start) - mx) > tol) return;
      const topY = g.bottom - (n.vel / 127) * g.hgt;
      const score = Math.abs(topY - my) + (this.selection.has(n) ? 0 : 30);
      if (score < bestScore) {
        bestScore = score;
        best = n;
      }
    });
    return best;
  }

  // ---------- 命中测试 ----------
  private hitNote(mx: number, my: number): { note: Note; edge: boolean } | null {
    const d = this.data;
    if (!d) return null;
    const v = this.v;
    const p = Math.floor(v.p0 - (my - this.rollTop) / v.ppp);
    const t = v.t0 + (mx - this.keyW) / v.pps;
    let found: { note: Note; edge: boolean } | null = null;
    this.eachVisible(t - 6 / v.pps, t + 6 / v.pps, (n) => {
      if (n.pitch !== p) return;
      const x = this.xOf(n.start);
      const w = Math.max(n.dur * v.pps, 4);
      if (mx < x || mx > x + w) return;
      const edgeW = clamp(w * 0.3, 3, 8);
      found = { note: n, edge: w >= 10 && mx > x + w - edgeW };
    });
    return found;
  }

  /** 遍历与时间区间 [tA, tB] 有交集的音符（按 start 升序，后者后画） */
  private eachVisible(tA: number, tB: number, fn: (n: Note) => void) {
    const d = this.data;
    if (!d) return;
    const notes = d.notes;
    let lo = 0;
    let hi = notes.length;
    const from = tA - d.maxNoteDur;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (notes[mid].start < from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < notes.length; i++) {
      const n = notes[i];
      if (n.start > tB) break;
      if (n.start + n.dur < tA) continue;
      if (!this.isShown(n)) continue;
      fn(n);
    }
  }

  private updateCursor() {
    const cv = this.canvas;
    if (this.clean) {
      cv.style.cursor = "none";
      return;
    }
    const m = this.mouse;
    if (this.mode === "perform") {
      if (m && this.performanceOptions.showPlayhead && Math.abs(m.x - this.xOf(this.playhead)) <= 7) cv.style.cursor = "ew-resize";
      else cv.style.cursor = "pointer";
      return;
    }
    if (this.drag?.kind === "overview-pan") {
      cv.style.cursor = "grabbing";
      return;
    }
    if (this.drag?.kind === "overview-edge") {
      cv.style.cursor = "ew-resize";
      return;
    }
    if (!m) return;
    if (this.pitchAtKey(m.x, m.y) !== null) {
      cv.style.cursor = this.pressedKey !== null ? "grabbing" : "pointer";
      return;
    }
    if (this.inOverview(m.x, m.y)) {
      const box = this.overviewBox();
      if (!box) cv.style.cursor = "default";
      else if (box.x1 - box.x0 >= 22 && (Math.abs(m.x - box.x0) <= 5 || Math.abs(m.x - box.x1) <= 5)) cv.style.cursor = "ew-resize";
      else if (m.x >= box.x0 && m.x <= box.x1) cv.style.cursor = "grab";
      else cv.style.cursor = "pointer";
    } else if (this.rulerH && m.y >= this.overviewH && m.y < this.rollTop && m.x >= this.keyW) cv.style.cursor = "pointer";
    else if (this.velH && m.y >= this.rollBottom) cv.style.cursor = this.hitVel(m.x, m.y) ? "ns-resize" : "default";
    else if (this.inRoll(m.x, m.y)) {
      const hit = this.hitNote(m.x, m.y);
      cv.style.cursor = hit ? (hit.edge ? "ew-resize" : "move") : "crosshair";
    } else cv.style.cursor = "default";
  }

  private clampView() {
    const v = this.v;
    // 时间轴长度要算上音频：MIDI 播完后编辑页 / 演奏页都还能跟着音频继续走
    let dur = this.data?.duration ?? 10;
    for (const wave of this.audioWaveforms) dur = Math.max(dur, wave.duration - this.midiDelay);
    if (this.mode === "edit") v.t0 = clamp(v.t0, 0, dur + 2);
    // 纵向滚动上限：不让画面翻出「有音符的音域」之外（上下各留 2 个半音）
    const d = this.data;
    if (!d || !d.notes.length) {
      v.p0 = clamp(v.p0, 12, 140);
      return;
    }
    const topMax = Math.min(127, d.maxPitch + 2) + 1;
    const bottomMin = Math.max(0, d.minPitch - 2);
    const visible = this.rollH / v.ppp;
    const lo = bottomMin + visible;
    v.p0 = lo <= topMax ? clamp(v.p0, lo, topMax) : (lo + topMax) / 2;
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = renderScale(r.width, r.height);
    this.w = r.width;
    this.h = r.height;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    this.overviewDirty = true;
    if (this.mode === "perform") this.fitPerformPitch();
    // 改变 canvas 尺寸会清空画布：当场重绘，避免切页/缩放窗口时闪一帧空白
    this.dirty = false;
    this.draw();
  }

  // ---------- 坐标 ----------
  private xOf(t: number) {
    return this.keyW + (t - this.v.t0) * this.v.pps;
  }
  private yTop(pitch: number) {
    return this.rollTop + (this.v.p0 - (pitch + 1)) * this.v.ppp;
  }

  /** 演奏页按小节分页或连续跟随；编辑页播放时翻页 */
  private syncFollow() {
    const v = this.v;
    if (this.mode === "perform") {
      const d = this.data;
      const x0 = this.keyW + PERFORM_PAD;
      const x1 = this.w - PERFORM_PAD;
      if (this.performanceOptions.continuousLinear) {
        let span = 7;
        if (d) {
          const tick = Math.max(0, secToTick(d, this.playhead));
          const ts = d.timeSigs[0] ?? { num: 4, den: 4 };
          const barTicks = Math.max(1, Math.round((d.ppq * 4 * ts.num) / ts.den));
          // 用纯时长做跨度，别拿 playhead 相减：位置为负（音频前奏）时那样会把画面缩小
          span = Math.max(tickToSec(d, tick + barTicks * this.performanceOptions.displayBars) - tickToSec(d, tick), 0.05);
        }
        v.pps = Math.max(x1 - x0, 1) / span;
        const lineX = x0 + (x1 - x0) * this.performanceOptions.playheadRatio;
        v.t0 = this.playhead - (lineX - this.keyW) / v.pps;
      } else {
        const L = this.performPageTicks();
        // 播放线停在终点且终点恰是页界时，留在最后一页的右端，不翻到空白页
        const pageIdx = (): number => {
          if (!d) return 0;
          // 位置可能为负（音频前奏）：加上延时后再折算小节
          let tk = Math.max(secToTick(d, Math.max(this.playhead + this.midiDelay, 0)), 0);
          if (d.endTick > 0 && tk >= d.endTick) tk = d.endTick - 1;
          return Math.max(0, Math.floor(tk / L));
        };
        let idx = pageIdx();
        if (this.playing && idx !== this.lastPerformPageIndex) {
          this.alignFixedModeToFirstNote(idx);
          idx = pageIdx();
        }
        this.lastPerformPageIndex = idx;
        // 页起点整体左移一个延时：第 0 页从音频最前开始，MIDI 音符自然落在段内靠右处
        const pageStart = (d ? tickToSec(d, idx * L) : 0) - this.midiDelay;
        const pageEnd = (d ? tickToSec(d, (idx + 1) * L) : PERFORM_BARS * 2) - this.midiDelay;
        const span = Math.max(pageEnd - pageStart, 1e-6);
        v.pps = Math.max(x1 - x0, 1) / span;
        const shiftedStart = pageStart + this.performPageOffset * span;
        // MIDI 播完后不再往没有音符的空白页跳：停在最后一页，播放线自己往后走，
        // 音频尾音照常出声（只影响画面，不影响播放）
        v.t0 = shiftedStart - (x0 - this.keyW) / v.pps;
      }
    } else if (this.playing && !this.drag) {
      const span = (this.w - this.keyW) / v.pps;
      if (this.playhead > v.t0 + span * 0.92 || this.playhead < v.t0) v.t0 = Math.max(0, this.playhead - span * 0.08);
    }
  }

  // ---------- 绘制 ----------
  /** 立即同步画一帧（离线导出逐帧渲染用，不依赖 rAF） */
  renderNow() {
    this.draw();
  }

  private draw() {
    const { ctx, w, h } = this;
    this.syncFollow();
    const perform = this.mode === "perform";
    const rect = this.canvas.getBoundingClientRect();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    paintPaper(ctx, w, h, rect.left, rect.top);

    if (perform) this.drawStage();

    ctx.save();
    ctx.beginPath();
    const clipL = perform ? this.keyW + PERFORM_PAD : this.keyW;
    const clipR = perform ? w - PERFORM_PAD : w;
    ctx.rect(clipL, this.rollTop, clipR - clipL, this.rollH);
    ctx.clip();
    if (!perform) {
      this.drawRows();
      this.drawGrid();
    }
    this.drawNotes();
    ctx.restore();

    if (!perform) {
      if (this.overviewH) this.drawOverview();
      this.drawKeys();
      if (this.rulerH) this.drawRuler();
      if (this.velH) this.drawVelLane();
      this.drawFrame();
      if (!this.data || this.data.notes.length === 0) this.drawEmptyState();
      this.drawMarquee();
      this.drawCursorReadout();
    }
    this.drawAudioLanes();
    this.drawPlayhead();
    if (perform) {
      this.drawMidiProgress();
      if (this.inlineChord) this.drawChordInline();
    }
  }

  /** 演奏页：只在每八度处留一条极淡的谱线，其余完全留白 */
  private drawStage() {
    const { ctx, w } = this;
    const [lo, hi] = this.visiblePitches();
    ctx.strokeStyle = ink(0.045);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let p = lo; p <= hi + 1; p++) {
      if (p % 12 !== 0) continue;
      const y = Math.round(this.yTop(p - 1)) + 0.5;
      ctx.moveTo(PERFORM_PAD, y);
      ctx.lineTo(w - PERFORM_PAD, y);
    }
    ctx.stroke();
  }

  private drawAudioLanes() {
    if (!this.audioWaveHeight) return;
    const { ctx, w } = this;
    const laneLeft = this.keyW + PERFORM_PAD;
    const laneRight = w - PERFORM_PAD;
    const laneTop = this.rollTop - this.audioWaveHeight;
    ctx.save();
    ctx.beginPath();
    ctx.rect(laneLeft, laneTop, Math.max(0, laneRight - laneLeft), this.audioWaveHeight);
    ctx.clip();
    const laneH = this.audioWaveHeight / this.audioWaveforms.length;
    const perform = this.mode === "perform";
    // 波形整体左移 delay 后，播放线与波形里「正在响的那一段」天然对齐，指针就用播放线位置
    const px = this.xOf(this.audioPlayhead);
    const showLine = this.performanceOptions.showPlayhead;
    for (let i = 0; i < this.audioWaveforms.length; i++) {
      const wave = this.audioWaveforms[i];
      const top = laneTop + i * laneH;
      const mid = top + laneH * 0.58;
      const amp = laneH * 0.32;
      // 视图范围是「音乐时间」，波形按缓冲时间画（左移 delay）：先换算到缓冲时间再取峰值
      const viewLeft = this.v.t0 + (laneLeft - this.keyW) / this.v.pps;
      const viewRight = this.v.t0 + (laneRight - this.keyW) / this.v.pps;
      const t0 = Math.max(0, viewLeft + this.midiDelay);
      const t1 = Math.min(wave.duration, viewRight + this.midiDelay);
      if (t1 <= t0 || wave.peaks.length === 0) continue;
      const first = Math.max(0, Math.floor((t0 / wave.duration) * wave.peaks.length));
      const last = Math.min(wave.peaks.length, Math.ceil((t1 / wave.duration) * wave.peaks.length));
      // 中线：一条更淡的基准
      ctx.strokeStyle = ink(0.07);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(laneLeft, Math.round(mid) + 0.5);
      ctx.lineTo(laneRight, Math.round(mid) + 0.5);
      ctx.stroke();
      const step = (wave.duration * this.v.pps) / wave.peaks.length;
      for (let j = first; j < last; j++) {
        const t = (j / wave.peaks.length) * wave.duration;
        const x = this.xOf(t - this.midiDelay);
        const half = Math.max(0.6, wave.peaks[j] * amp);
        const strength = clamp(wave.peaks[j] * 1.6, 0, 1);
        if (perform && x + step <= px + 0.5) {
          // 播放线已经扫过：亮金；紧靠播放线的一段最亮，向后渐渐回落（和音符的扫光一致）
          const k = showLine ? clamp(1 - (px - x) / 74, 0, 1) : 0;
          const a = 0.55 + strength * 0.4;
          ctx.fillStyle = k > 0.02
            ? `rgba(${Math.round(236 + 19 * k)},${Math.round(200 + 38 * k)},${Math.round(104 + 74 * k)},${a})`
            : `rgba(236,200,104,${a})`;
        } else {
          // 未播放：极淡的石墨色，像铅笔在纸上的草稿
          ctx.fillStyle = `rgba(58,52,44,${0.16 + strength * 0.32})`;
        }
        ctx.fillRect(x, mid - half, Math.max(step - 0.6, 0.7), half * 2);
      }
    }
    ctx.restore();
    // 波形区与音符区之间一条发丝线
    ctx.strokeStyle = ink(0.08);
    ctx.beginPath();
    ctx.moveTo(0, Math.round(laneTop + this.audioWaveHeight) + 0.5);
    ctx.lineTo(w, Math.round(laneTop + this.audioWaveHeight) + 0.5);
    ctx.stroke();
  }

  /** MIDI 力度概览：刻度高度由该时间片内实际发声音符的力度汇总得出。 */
  private drawMidiProgress() {
    if (!this.performanceOptions.showMidiProgress) return;
    const d = this.data;
    const duration = Math.max(d?.endSec ?? 0, 0);
    const left = this.keyW + PERFORM_PAD;
    const right = this.w - PERFORM_PAD;
    if (!d || duration <= 0 || right - left < 48) return;

    const ctx = this.ctx;
    const y = this.rollBottom;
    const height = this.performProgressHeight;
    const labelWidth = 96;
    const barsRight = Math.max(left + 1, right - labelWidth);
    const barsWidth = barsRight - left;
    const count = clamp(Math.floor(barsWidth / 3), 1, 600);
    let envelope = this.midiProgressEnvelope;
    if (envelope.version !== this.dataVersion || envelope.count !== count || envelope.duration !== duration) {
      const energy = new Float32Array(count);
      for (const note of d.notes) {
        if (note.dur <= 0) continue;
        const from = clamp(Math.floor((Math.max(0, note.start) / duration) * count), 0, count - 1);
        const to = clamp(Math.ceil((Math.min(duration, note.start + note.dur) / duration) * count), from + 1, count);
        const strength = (note.vel / 127) ** 2;
        for (let i = from; i < to; i++) energy[i] += strength;
      }
      let peak = 0;
      for (const value of energy) peak = Math.max(peak, value);
      const values = peak > 0 ? Float32Array.from(energy, (value) => Math.sqrt(value / peak)) : energy;
      envelope = this.midiProgressEnvelope = { version: this.dataVersion, count, duration, values };
    }

    const progress = clamp(this.playhead / duration, 0, 1);
    const baseline = y + height - 7;
    // 分隔发丝线
    ctx.strokeStyle = ink(0.10);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, Math.round(y) + 0.5);
    ctx.lineTo(right, Math.round(y) + 0.5);
    ctx.stroke();

    const step = barsWidth / count;
    const barWidth = Math.max(1, Math.min(2, step * 0.52));
    for (let i = 0; i < count; i++) {
      const level = envelope.values[i];
      if (level <= 0) continue;
      const barHeight = 2 + level * (height - 13);
      const x = left + (i + 0.5) * step - barWidth / 2;
      const played = (i + 0.5) / count <= progress;
      ctx.fillStyle = played ? "rgba(166,128,58,0.78)" : ink(0.20);
      ctx.fillRect(x, baseline - barHeight, barWidth, barHeight);
    }

    const cursorX = left + progress * barsWidth;
    ctx.strokeStyle = "rgba(166,128,58,0.8)";
    ctx.beginPath();
    ctx.moveTo(Math.round(cursorX) + 0.5, y + 3);
    ctx.lineTo(Math.round(cursorX) + 0.5, baseline + 2);
    ctx.stroke();
    ctx.fillStyle = T.gold;
    diamond(ctx, cursorX, y + 3, 2.4);
    ctx.fill();

    const format = (seconds: number) => {
      const whole = Math.floor(Math.max(0, seconds));
      return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}.${Math.floor((seconds % 1) * 10)}`;
    };
    setFont(ctx, 9.5, FONT_TEXT, 400, 0.7);
    ctx.fillStyle = ink(0.45);
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(`${format(Math.min(this.playhead, duration))} / ${format(duration)}`, right, y + height / 2 + 1);
    ctx.textAlign = "left";
  }

  private visiblePitches(): [number, number] {
    const v = this.v;
    const lo = Math.floor(v.p0 - this.rollH / v.ppp) - 1;
    const hi = Math.ceil(v.p0) + 1;
    return [clamp(lo, 0, 127), clamp(hi, 0, 127)];
  }

  private drawRows() {
    const { ctx, w } = this;
    const v = this.v;
    const [lo, hi] = this.visiblePitches();
    // 黑键行：极淡的墨色洗底
    for (let p = lo; p <= hi; p++) {
      if (!BLACK[p % 12]) continue;
      ctx.fillStyle = C.rowBlack;
      ctx.fillRect(this.keyW, this.yTop(p), w - this.keyW, v.ppp);
    }
    // 横向发丝线：八度线略深
    ctx.lineWidth = 1;
    for (let p = lo; p <= hi + 1; p++) {
      const y = Math.round(this.yTop(p - 1)) + 0.5;
      ctx.strokeStyle = p % 12 === 0 ? C.gridOctave : C.grid;
      ctx.beginPath();
      ctx.moveTo(this.keyW, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
  }

  /** 遍历可见区间内的拍线：回调 (秒, 是否小节线, 小节号, 是否为 1/4 拍细分) */
  private forEachBeat(fn: (sec: number, bar: boolean, barNo: number, sub: boolean) => void) {
    const d = this.data;
    if (!d) return;
    const v = this.v;
    const tEnd = v.t0 + (this.w - this.keyW) / v.pps;
    const tick0 = Math.max(0, Math.floor(secToTick(d, Math.max(v.t0, 0)) / d.ppq) - 1);
    const tick1 = Math.ceil(secToTick(d, Math.max(tEnd, 0)) / d.ppq) + 1;
    // 用第一个速度估算像素间距（仅用于决定抽稀程度）
    const pxBeat = (d.tempos[0].uspq / 1e6) * v.pps;
    const ts = d.timeSigs[0];
    const beatsPerBar = ts.num * (4 / ts.den);
    const pxBar = pxBeat * beatsPerBar;
    const barStep = pxBar >= 14 ? 1 : Math.ceil(14 / pxBar);
    const showBeats = pxBeat >= 12;
    // 拍内细分线：跟随当前吸附精度（1/8→每拍 2 份，1/16→4 份，1/32→8 份；关闭/BEAT 时最多 4 份），
    // 在相邻线间距不小于 10px 的前提下取最细的一档，这样音符落在吸附格上就一定落在可见的线上
    const target = this.snapDiv > 0 ? Math.max(1, Math.min(8, this.snapDiv / 4)) : 4;
    let subs = 1;
    for (const c of [2, 4, 8]) if (c <= target && pxBeat / c >= 10) subs = c;

    for (let beat = tick0; beat <= tick1; beat++) {
      const isBar = beat % beatsPerBar === 0;
      const barNo = Math.floor(beat / beatsPerBar) + 1;
      if (isBar) {
        if ((barNo - 1) % barStep === 0) fn(tickToSec(d, beat * d.ppq), true, barNo, false);
      } else if (showBeats) {
        fn(tickToSec(d, beat * d.ppq), false, barNo, false);
      }
      if (subs > 1) {
        for (let s = 1; s < subs; s++) fn(tickToSec(d, (beat + s / subs) * d.ppq), false, barNo, true);
      }
    }
  }

  private drawGrid() {
    const { ctx } = this;
    ctx.lineWidth = 1;
    this.forEachBeat((sec, bar, _n, sub) => {
      const x = Math.round(this.xOf(sec)) + 0.5;
      ctx.strokeStyle = bar ? C.bar : sub ? C.grid : C.beat;
      ctx.beginPath();
      ctx.moveTo(x, this.rollTop);
      ctx.lineTo(x, this.rollBottom);
      ctx.stroke();
    });
  }

  /** 音符材质色：未播放是暖灰，播放后变成香槟金；多 MIDI 时按文件区分色调（第一个文件保持金色） */
  private noteFill(n: Note, lit: boolean): string {
    const bucket = Math.min(15, (n.vel / 8) | 0);
    const file = this.fileIndexOf(n.track);
    const key = `${file}:${n.track}:${bucket}:${lit ? 1 : 0}:${this.mode === "perform" ? 1 : 0}`;
    let c = this.colorCache.get(key);
    if (!c) {
      const m = material(n.track);
      const v = bucket / 15;
      const dh = ((m.h - 41 + 540) % 360) - 180; // 轨道色相相对金色的偏移
      if (this.mode === "edit" || lit) {
        // 钢琴卷帘的金色（按导入顺序换色）；演奏页已播放的音符与之一致
        const p = FILE_HUES[file % FILE_HUES.length];
        const sat = p.s + v * 6;
        const light = (file === 0 ? 65 : 62) + v * 6;
        c = `hsl(${p.h} ${sat}% ${light}%)`;
      } else if (this.mode === "perform") {
        // 未播放（演奏页）：暖灰，不用黑色；暗色主题下压暗到接近底色但保持可辨
        c = `hsl(${38 + clamp(dh * 0.08, -14, 14)} ${isDark() ? 9 : 7}% ${isDark() ? 30 - v * 10 : 68 - v * 9}%)`;
      } else {
        // 未播放（卷帘页）：比暖灰略深、略带轨道色，便于分辨轨道
        c = `hsl(${m.h} ${m.s * 0.7}% ${isDark() ? 32 - v * 10 : 56 - v * 9}%)`;
      }
      this.colorCache.set(key, c);
    }
    return c;
  }

  /** 音符所属文件的导入顺序（0 = 第一个导入的文件 → 金色） */
  private fileIndexOf(track: number): number {
    if (this.trackFileVersion !== this.dataVersion) {
      const d = this.data;
      const order = new Map<number, number>();
      d?.files.forEach((f, i) => order.set(f.id, i));
      this.trackFileIndex = (d?.tracks ?? []).map((t) => order.get(t.fileId) ?? 0);
      this.trackFileVersion = this.dataVersion;
    }
    return this.trackFileIndex[track] ?? 0;
  }

  private noteColor(n: Note): string {
    return this.noteFill(n, false);
  }

  /** 把 hsl 颜色拆成数值，用来做同色的亮阶（扫光 / 泛光跟随音符自己的颜色） */
  private hslParts(color: string): { h: number; s: number; l: number } | null {
    const m = /hsl\(\s*([\d.]+)\s+([\d.]+)%\s+([\d.]+)%/.exec(color);
    return m ? { h: Number(m[1]), s: Number(m[2]), l: Number(m[3]) } : null;
  }

  private noteGlow(n: Note): string {
    const c = this.hslParts(this.noteColor(n));
    if (!c) return "hsla(44, 85%, 62%, 0.5)";
    return `hsla(${c.h}, ${c.s}%, ${Math.min(95, c.l + 8)}%, 0.5)`;
  }

  /** 播放线扫过时的内部渐变：扫过处是音符自己的亮阶，向两侧迅速回落到材质色 */
  private sweepFill(n: Note, x: number, nw: number): string | CanvasGradient {
    const lit = this.noteFill(n, true);
    const showLine = this.mode === "edit" || this.performanceOptions.showPlayhead;
    if (!showLine) return lit;
    const px = this.xOf(this.playhead);
    if (px <= x + 0.5) return lit;
    const c = this.hslParts(lit);
    const hot = c ? `hsl(${c.h} ${Math.min(100, c.s + 4)}% ${Math.min(97, c.l + 22)}%)` : "rgb(255, 238, 178)";
    const ctx = this.ctx;
    const g = ctx.createLinearGradient(x, 0, x + nw, 0);
    const rel = clamp((px - x) / Math.max(nw, 1), 0, 1);
    const back = clamp(rel - 74 / Math.max(nw, 1), 0, 1);
    const fwd = clamp(rel + 15 / Math.max(nw, 1), 0, 1);
    g.addColorStop(0, lit);
    if (back > 0) g.addColorStop(back, lit);
    g.addColorStop(rel, hot);
    if (fwd > rel) g.addColorStop(fwd, lit);
    if (fwd < 1) g.addColorStop(1, lit);
    return g;
  }

  /** 刚离开播放线的音符：短暂的回弹（先落回去，略过冲后归位） */
  private springOffset(n: Note, now: number): number {
    const t0 = this.spring.get(n);
    if (t0 === undefined) return 0;
    const u = clamp((now - t0) / 360, 0, 1);
    const e = 1 - u;
    return 2 * e * e * e;
  }

  /** 同音高、紧接着当前音符开始的音符（允许 MIDI 常见的提前 1~2 tick 结束） */
  private hasSamePitchNextAt(n: Note): boolean {
    this.ensurePitchIndex();
    const end = n.startTick + n.durTick;
    for (let d = 0; d <= 2; d++) if (this.pitchStart.has(n.pitch + ":" + (end + d))) return true;
    return false;
  }

  /** 同音高、紧挨在当前位置之前的音符（它的结束 tick 落在当前音符起点前 0~2 tick 内） */
  private hasSamePitchPrevAt(n: Note): boolean {
    this.ensurePitchIndex();
    for (let d = 0; d <= 2; d++) if (this.pitchEnd.has(n.pitch + ":" + (n.startTick - d))) return true;
    return false;
  }

  private ensurePitchIndex() {
    if (this.pitchStartVersion === this.dataVersion) return;
    this.pitchStart.clear();
    this.pitchEnd.clear();
    for (const note of this.data?.notes ?? []) {
      this.pitchStart.set(note.pitch + ":" + note.startTick, note);
      this.pitchEnd.set(note.pitch + ":" + (note.startTick + note.durTick), note);
    }
    this.pitchStartVersion = this.dataVersion;
  }

  private drawNotes() {
    const d = this.data;
    if (!d) return;
    const perform = this.mode === "perform";
    if (perform && !this.performanceOptions.showMidi) {
      this.underPlayhead.clear();
      this.spring.clear();
      return;
    }
    const { ctx } = this;
    const v = this.v;
    const tEnd = v.t0 + (this.w - this.keyW) / v.pps;
    // 音符上下留白随行高缩放：行很矮时仍在行内居中，不会贴着上沿、下面空出一截
    // 并与横向发丝线（取整像素）对齐：音符夹在上下两条线之间
    const gap = clamp(v.ppp * 0.06, 0.2, 0.5);
    const now = performance.now();

    // 播放线当前覆盖的音符（播放线刚开始的那一刻不算，保证初始整页都是暗色）
    const under = new Set<Note>();
    if (perform) {
      this.eachVisible(this.playhead, this.playhead, (n) => {
        if (this.playhead > n.start && this.playhead < n.start + n.dur) under.add(n);
      });
    }
    for (const n of this.underPlayhead) if (!under.has(n)) this.spring.set(n, now);
    this.underPlayhead = under;
    if (this.spring.size) {
      for (const [n, t0] of this.spring) if (now - t0 > 380) this.spring.delete(n);
      this.springWake = now + 400;
    }

    const round = "roundRect" in Path2D.prototype;
    // 每个音符先攒起来，最后按固定次序逐枚绘制（叠放只由数据决定，与视口、播放状态无关）
    const items: {
      n: Note;
      x: number;
      y: number;
      nw: number;
      h: number;
      lit: boolean;
      fill: string;
      file: number;
      count: number;
    }[] = [];
    const selPath = new Path2D();
    let hasSel = false;
    const sounding: { n: Note; x: number; y: number; nw: number; h: number }[] = [];

    // 每个 MIDI 文件的音符总数（决定叠放：多的置底、少的置顶）
    const fileCount = new Map<number, number>();
    if (this.data) {
      for (const note of this.data.notes) {
        const f = this.fileIndexOf(note.track);
        fileCount.set(f, (fileCount.get(f) ?? 0) + 1);
      }
    }

    // 分页模式：上一页跨过来的音符不画（否则页首会漏出一点点尾巴）
    const pagedPerform = perform && !this.performanceOptions.continuousLinear;
    const pageStartTime = this.v.t0 + PERFORM_PAD / this.v.pps;

    const emit = (n: Note, x: number, y: number, nw: number, h: number, lit: boolean) => {
      if (under.has(n)) {
        sounding.push({ n, x, y, nw, h });
      } else {
        const file = this.fileIndexOf(n.track);
        items.push({
          n,
          x,
          y,
          nw,
          h,
          lit,
          fill: this.noteFill(n, lit),
          file,
          count: fileCount.get(file) ?? 0,
        });
      }
      if (this.mode === "edit" && this.selection.has(n)) {
        hasSel = true;
        selPath.rect(x + 0.5, y + 0.5, Math.max(nw - 1, 1), Math.max(h - 1, 1));
      }
    };

    this.eachVisible(v.t0, tEnd, (n) => {
      if (pagedPerform && n.start < pageStartTime - 1e-4) return;
      const lit = perform && this.playhead > n.start;
      const attackTime = Math.max(0.025, Math.min(0.075, n.dur * 0.5));
      const attack = clamp((this.playhead - n.start) / attackTime, 0, 1);
      const easedAttack = attack * attack * (3 - 2 * attack);
      const sink = under.has(n) ? 2 * easedAttack : this.springOffset(n, now);
      // 统一间隙：横竖都用「设备像素」算，1.3 缩放到当前 dpr 后取整，
      // 再把音符的上下左右都对齐到设备像素格 → 两页、两个方向看到的缝完全一样宽
      const dpr = this.dpr;
      const gapDev = Math.max(1, Math.round(1.3 * dpr));
      const yTopDev = Math.round(this.yTop(n.pitch) * dpr);
      const yBotDev = Math.round((this.yTop(n.pitch) + v.ppp) * dpr);
      const hDev = Math.max(yBotDev - yTopDev - gapDev, Math.round(1.5 * dpr));
      const yDev = yTopDev + Math.floor((yBotDev - yTopDev - hDev) / 2);
      let leftDev = Math.round(this.xOf(n.start) * dpr);
      let rightDev = Math.round(this.xOf(n.start + n.dur) * dpr);
      // 同一音高上首尾相接的音符：右沿让出同一条缝
      if (this.hasSamePitchNextAt(n) && (rightDev - leftDev) / dpr > 6) rightDev -= gapDev;
      const x = leftDev / dpr;
      const nw = Math.max((rightDev - leftDev) / dpr, 1.5);
      const h = hDev / dpr;
      const y = yDev / dpr + sink;
      emit(n, x, y, nw, h, lit);
    });

    // 叠放次序固定：音符数量最多的 MIDI 置底（先画）、最少的置顶；同数量按文件序号、再按起始时间
    // 音符本身不做任何偏移，完全对齐；叠放只决定重叠处显示谁
    items.sort((a, b) => b.count - a.count || a.file - b.file || a.n.start - b.n.start);
    for (const it of items) {
      const p = new Path2D();
      const r = Math.min(1.6, it.h / 2, it.nw / 2);
      if (round && it.nw >= 6 && it.h >= 6) p.roundRect(it.x, it.y, it.nw, it.h, r);
      else p.rect(it.x, it.y, it.nw, it.h);
      ctx.fillStyle = it.fill;
      ctx.fill(p);
      if (it.lit) {
        // 已播放：一圈极淡的泛光
        ctx.save();
        ctx.globalAlpha = 0.16;
        ctx.strokeStyle = it.fill;
        ctx.lineWidth = 3;
        ctx.stroke(p);
        ctx.restore();
      }
    }

    // 正在发光、正在被播放线扫过的音符：逐个绘制（数量很少）
    for (const s of sounding) {
      const { n, x, y, nw, h } = s;
      const p = new Path2D();
      const r = Math.min(1.6, h / 2, nw / 2);
      if (round && nw >= 6 && h >= 6) p.roundRect(x, y, nw, h, r);
      else p.rect(x, y, nw, h);
      ctx.save();
      ctx.shadowColor = this.noteGlow(n);
      ctx.shadowBlur = 16;
      ctx.fillStyle = this.sweepFill(n, x, nw);
      ctx.fill(p);
      ctx.restore();
      ctx.save();
      ctx.globalAlpha = 0.3;
      ctx.strokeStyle = this.noteFill(n, true);
      ctx.lineWidth = 2;
      ctx.stroke(p);
      ctx.restore();
      if (this.mode === "edit" && this.selection.has(n)) {
        hasSel = true;
        selPath.rect(x + 0.5, y + 0.5, Math.max(nw - 1, 1), Math.max(h - 1, 1));
      }
    }

    if (hasSel) {
      ctx.save();
      // 选中时保持音符原色，只描白色边框。
      ctx.strokeStyle = "rgba(255,255,255,0.96)";
      ctx.lineWidth = 1.5;
      ctx.stroke(selPath);
      ctx.restore();
    }
  }

  private drawPlayhead() {
    if (this.mode === "perform" && !this.performanceOptions.showPlayhead) return;
    const x = Math.round(this.xOf(this.playhead)) + 0.5;
    if (x < this.keyW || x > this.w) return;
    const { ctx } = this;
    const perform = this.mode === "perform";
    const top = perform ? 0 : this.overviewH;

    ctx.lineWidth = 2;
    ctx.strokeStyle = "rgba(236,204,112,0.4)";
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, perform ? this.rollTop + this.rollH : this.h);
    ctx.stroke();

    // 顶部一枚小菱形，作为播放线的起点标记
    const my = top + 8;
    ctx.fillStyle = "rgba(236,204,112,0.5)";
    diamond(ctx, x, my, 3.2);
    ctx.fill();
    ctx.strokeStyle = "rgba(236,204,112,0.35)";
    ctx.beginPath();
    ctx.moveTo(x - 5, my);
    ctx.lineTo(x + 5, my);
    ctx.lineWidth = 1;
    ctx.stroke();
  }

  /** 教会调式文字（演奏页设置打开时非空；由 main 转交给统计面板画在五度圈圆心） */
  churchModeText(): string {
    return this.performanceOptions.showChurchMode ? this.churchModeLabel() : "";
  }

  /** 统计面板隐藏时：和弦名画在底部中央预留的带子里。标题位置固定，名字在下方固定槽位 */
  private drawChordInline() {
    if (!this.performanceOptions.showChord) return;
    const { ctx, w } = this;
    const band = this.chordBandH;
    if (!band) return;
    const cx = (this.keyW + w) / 2;
    const nameY = this.rollBottom - 26;
    const capY = nameY - 44;
    setFont(ctx, 8.5, FONT_DISPLAY, 500, 3);
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = T.goldDeep;
    ctx.fillText("CHORD", cx, capY);
    const tw = ctx.measureText("CHORD").width;
    ctx.strokeStyle = T.gold45;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - tw / 2 - 20, capY - 3);
    ctx.lineTo(cx - tw / 2 - 8, capY - 3);
    ctx.moveTo(cx + tw / 2 + 8, capY - 3);
    ctx.lineTo(cx + tw / 2 + 20, capY - 3);
    ctx.stroke();
    if (!this.chordText) return;
    setFont(ctx, 38, FONT_DISPLAY, 400, 1.8);
    ctx.fillStyle = T.ink;
    ctx.fillText(this.chordText, cx, nameY);
  }

  /** 教会调式：按全曲音级分布估计；结果只随音符数据变化，缓存起来避免每帧遍历全部音符 */
  private churchModeLabel(): string {
    if (this.churchCache.version === this.dataVersion) return this.churchCache.label;
    const label = this.estimateChurchMode();
    this.churchCache = { version: this.dataVersion, label };
    return label;
  }

  private estimateChurchMode(): string {
    const notes = this.data?.notes.filter((n) => n.channel !== 9) ?? [];
    if (notes.length < 8) return "";
    const weights = Array.from({ length: 12 }, () => 0);
    for (const note of notes) weights[note.pitch % 12] += Math.max(note.dur, 0.01) * (note.vel / 127);
    const total = weights.reduce((sum, x) => sum + x, 0);
    if (total <= 0) return "";
    const modes: [string, number[]][] = [
      ["Ionian", [0, 2, 4, 5, 7, 9, 11]],
      ["Dorian", [0, 2, 3, 5, 7, 9, 10]],
      ["Phrygian", [0, 1, 3, 5, 7, 8, 10]],
      ["Lydian", [0, 2, 4, 6, 7, 9, 11]],
      ["Mixolydian", [0, 2, 4, 5, 7, 9, 10]],
      ["Aeolian", [0, 2, 3, 5, 7, 8, 10]],
      ["Locrian", [0, 1, 3, 5, 6, 8, 10]],
    ];
    let best = "";
    let bestScore = -Infinity;
    for (let root = 0; root < 12; root++) {
      for (const [name, intervals] of modes) {
        const scale = intervals.map((i) => (root + i) % 12);
        const inScale = scale.reduce((sum, p) => sum + weights[p], 0);
        const score = inScale / total + (weights[root] / total) * 0.12;
        if (score > bestScore) {
          bestScore = score;
          best = `${NAMES[root]} ${name}`;
        }
      }
    }
    return bestScore > 0.76 ? best : "";
  }

  /** 确保总览的离线缓存与统计范围是最新的（仅在音符/过滤/尺寸变化时重绘） */
  private ensureOverview() {
    const d = this.data;
    const ow = Math.max(1, Math.round(this.w - KEY_W));
    const pw = Math.round(ow * this.dpr);
    const ph = Math.round(OVERVIEW_H * this.dpr);
    if (!this.overviewDirty && this.overviewCanvas.width === pw && this.overviewCanvas.height === ph) return;
    this.overviewDirty = false;
    this.overviewCanvas.width = pw;
    this.overviewCanvas.height = ph;
    const octx = this.overviewCanvas.getContext("2d", { alpha: false })!;
    octx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    octx.fillStyle = C.panelDeep;
    octx.fillRect(0, 0, ow, OVERVIEW_H);

    this.overviewStats = d ? this.shownStats() : { lo: 48, hi: 72, end: 0 };
    const st = this.overviewStats;
    if (!d || st.end <= 0) return;

    const padY = 3;
    const innerH = OVERVIEW_H - padY * 2;
    const pSpan = st.hi - st.lo;
    const pxPerSec = ow / st.end;
    // 总览保持单色（像一枚小小的墨线谱），多轨只靠音符密度体现
    const path = new Path2D();
    for (const n of d.notes) {
      if (!this.isShown(n)) continue;
      const x = n.start * pxPerSec;
      const nw = Math.max(n.dur * pxPerSec, 1.2);
      const y = pSpan > 0 ? padY + ((st.hi - n.pitch) / pSpan) * Math.max(innerH - 2, 1) : padY + innerH / 2 - 1;
      path.rect(x, y, nw, 2);
    }
    octx.fillStyle = ink(0.42);
    octx.fill(path);
    octx.globalAlpha = 1;
  }

  private overviewBox(): { x0: number; x1: number; ow: number; totalEnd: number } | null {
    this.ensureOverview();
    const ow = this.w - KEY_W;
    const totalEnd = this.overviewStats.end;
    if (ow <= 0 || totalEnd <= 0) return null;
    const v = this.v;
    const span = ow / v.pps;
    const rawX0 = (v.t0 / totalEnd) * ow;
    const rawX1 = ((v.t0 + span) / totalEnd) * ow;
    let bx0 = clamp(rawX0, 0, ow);
    let bx1 = clamp(rawX1, 0, ow);
    const minW = Math.min(10, ow);
    if (bx1 - bx0 < minW) {
      const mid = rawX1 <= 0 ? minW / 2 : rawX0 >= ow ? ow - minW / 2 : (bx0 + bx1) / 2;
      bx0 = clamp(mid - minW / 2, 0, ow - minW);
      bx1 = bx0 + minW;
    }
    return { x0: KEY_W + bx0, x1: KEY_W + bx1, ow, totalEnd };
  }

  private drawOverview() {
    const { ctx, w } = this;
    const ow = w - KEY_W;
    if (ow <= 0) return;
    this.ensureOverview();

    ctx.fillStyle = C.panel;
    ctx.fillRect(0, 0, KEY_W, this.rollTop);
    ctx.drawImage(this.overviewCanvas, KEY_W, 0, ow, OVERVIEW_H);

    const box = this.overviewBox();
    if (box) {
      // 视口外蒙一层羊皮纸，视线自然落在当前窗口
      ctx.fillStyle = paper(0.55);
      if (box.x0 > KEY_W) ctx.fillRect(KEY_W, 0, box.x0 - KEY_W, OVERVIEW_H);
      if (box.x1 < w) ctx.fillRect(box.x1, 0, w - box.x1, OVERVIEW_H);

      const bw = Math.max(box.x1 - box.x0, 2);
      ctx.fillStyle = T.gold10;
      ctx.fillRect(box.x0, 0, bw, OVERVIEW_H);
      ctx.strokeStyle = "rgba(197,160,89,0.55)";
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(box.x0) + 0.5, 0.5, Math.max(Math.round(bw) - 1, 1), OVERVIEW_H - 1);
      ctx.fillStyle = "rgba(197,160,89,0.85)";
      diamond(ctx, box.x0, OVERVIEW_H / 2, 2.4);
      ctx.fill();
      diamond(ctx, box.x1, OVERVIEW_H / 2, 2.4);
      ctx.fill();

      if (this.playhead >= 0 && this.playhead <= box.totalEnd) {
        const px = Math.round(KEY_W + (this.playhead / box.totalEnd) * box.ow) + 0.5;
        ctx.strokeStyle = "rgba(163,126,56,0.6)";
        ctx.beginPath();
        ctx.moveTo(px, 2);
        ctx.lineTo(px, OVERVIEW_H - 2);
        ctx.stroke();
      }
    }

    ctx.strokeStyle = ink(0.10);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, OVERVIEW_H - 0.5);
    ctx.lineTo(w, OVERVIEW_H - 0.5);
    ctx.stroke();
  }

  private drawKeys() {
    const { ctx } = this;
    const v = this.v;
    ctx.fillStyle = C.panel;
    ctx.fillRect(0, this.rollTop, KEY_W, this.rollH);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, this.rollTop, KEY_W, this.rollH);
    ctx.clip();
    const [lo, hi] = this.visiblePitches();
    const sounding = new Map<number, Note>();
    if (this.data) {
      this.eachVisible(this.playhead, this.playhead, (n) => {
        if (this.playhead > n.start && this.playhead < n.start + n.dur) sounding.set(n.pitch, n);
      });
    }
    for (let p = lo; p <= hi; p++) {
      const y = this.yTop(p);
      const black = BLACK[p % 12];
      const active = sounding.get(p);
      const w = black ? KEY_W * 0.6 : KEY_W - 1;
      const keyH = Math.max(v.ppp - 1.2, 1);
      ctx.fillStyle = black ? (isDark() ? "#14120f" : "#3b3732") : (isDark() ? "#2b2721" : "#fbf9f3");
      ctx.fillRect(0, y + 0.5, w, keyH);
      if (active) {
        ctx.fillStyle = black ? "rgba(224,190,124,0.55)" : "rgba(197,160,89,0.32)";
        ctx.fillRect(0, y + 0.5, w, keyH);
      }
      // 鼠标按住的琴键：亮金罩色，像真的按下去
      if (this.pressedKey === p) {
        ctx.fillStyle = black ? "rgba(236,204,120,0.85)" : "rgba(197,160,89,0.55)";
        ctx.fillRect(0, y + 0.5, w, keyH);
      }
      if (!black) {
        ctx.strokeStyle = ink(0.09);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y) + 0.5);
        ctx.lineTo(w, Math.round(y) + 0.5);
        ctx.stroke();
      } else if (v.ppp >= 9) {
        ctx.strokeStyle = "rgba(255,250,235,0.12)";
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y) + 1.5);
        ctx.lineTo(w, Math.round(y) + 1.5);
        ctx.stroke();
      }
      if (p % 12 === 0 || (v.ppp >= 17 && !black)) {
        setFont(ctx, 8.5, FONT_TEXT, 400, 0.5);
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillStyle = active ? ink(0.85) : black ? paper(0.55) : ink(0.40);
        if (black) ctx.fillText(pitchName(p), KEY_W * 0.6 - 6, y + v.ppp / 2);
        else ctx.fillText(pitchName(p), KEY_W - 11, y + v.ppp / 2);
      }
      // 每个 C 的八度分界：一道极细的金线，像琴键上的刻线
      if (p % 12 === 0) {
        ctx.strokeStyle = "rgba(197,160,89,0.45)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, Math.round(y + v.ppp) + 0.5);
        ctx.lineTo(KEY_W - 1, Math.round(y + v.ppp) + 0.5);
        ctx.stroke();
      }
    }
    ctx.restore();
    ctx.strokeStyle = ink(0.14);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(KEY_W - 0.5, this.rollTop);
    ctx.lineTo(KEY_W - 0.5, this.rollBottom);
    ctx.stroke();
  }

  private drawRuler() {
    const { ctx, w } = this;
    const top = this.overviewH;
    ctx.save();
    ctx.beginPath();
    ctx.rect(KEY_W, top, w - KEY_W, RULER_H);
    ctx.clip();
    setFont(ctx, 9.5, FONT_TEXT, 400, 0.4);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    let lastBarX = -999;
    this.forEachBeat((sec, bar, barNo, sub) => {
      if (sub) return;
      const x = Math.round(this.xOf(sec)) + 0.5;
      ctx.strokeStyle = bar ? ink(0.34) : ink(0.12);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, top + (bar ? 22 : 26));
      ctx.lineTo(x, top + RULER_H - 3);
      ctx.stroke();
      if (bar) {
        ctx.fillStyle = ink(0.55);
        ctx.fillText(String(barNo), x + 5, top + 18);
        // 小节线够宽时，在标尺底边嵌一枚小金菱
        if (x - lastBarX >= 42) {
          ctx.fillStyle = "rgba(197,160,89,0.6)";
          diamond(ctx, x, top + RULER_H - 4, 2);
          ctx.fill();
        }
        lastBarX = x;
      }
    });
    ctx.restore();
    // 标尺下沿
    ctx.strokeStyle = ink(0.12);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, top + RULER_H - 0.5);
    ctx.lineTo(w, top + RULER_H - 0.5);
    ctx.stroke();
  }

  private drawVelLane() {
    const { ctx, w, h } = this;
    const v = this.v;
    const top = h - VEL_H;
    const g = this.velGeom();
    const yOf = (val: number) => g.bottom - (val / 127) * g.hgt;

    ctx.fillStyle = C.panel;
    ctx.fillRect(0, top, KEY_W, VEL_H);
    setFont(ctx, 7, FONT_DISPLAY, 500, 2);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = ink(0.45);
    ctx.fillText("VELOCITY", 11, top + 17);

    ctx.save();
    ctx.beginPath();
    ctx.rect(KEY_W, top, w - KEY_W, VEL_H);
    ctx.clip();

    ctx.lineWidth = 1;
    for (const val of [127, 64, 1]) {
      const y = Math.round(yOf(val)) + 0.5;
      ctx.strokeStyle = val === 64 ? C.grid : C.gridOctave;
      ctx.beginPath();
      ctx.moveTo(KEY_W, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.strokeStyle = ink(0.045);
    this.forEachBeat((sec, bar, _n, sub) => {
      if (!bar || sub) return;
      const x = Math.round(this.xOf(sec)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, top);
      ctx.lineTo(x, h);
      ctx.stroke();
    });

    const tEnd = v.t0 + (w - KEY_W) / v.pps;
    const picked: Note[] = [];
    this.eachVisible(v.t0, tEnd, (n) => {
      const x = this.xOf(n.start);
      if (x < KEY_W - 2 || x > w) return;
      const sel = this.selection.has(n);
      const y = yOf(n.vel);
      ctx.fillStyle = sel ? ink(0.9) : this.noteColor(n);
      ctx.globalAlpha = sel ? 1 : 0.9;
      ctx.fillRect(Math.round(x) - 0.5, y, 1, g.bottom - y);
      ctx.fillRect(Math.round(x) - 1.5, y - 2, 4, 2);
      ctx.globalAlpha = 1;
      if (sel) picked.push(n);
    });
    setFont(ctx, 8.5, FONT_TEXT, 400, 0);
    ctx.fillStyle = ink(0.65);
    ctx.textBaseline = "alphabetic";
    for (const n of picked.slice(0, 12)) {
      ctx.fillText(String(n.vel), Math.round(this.xOf(n.start)) + 5, Math.max(yOf(n.vel) - 4, top + 10));
    }
    ctx.restore();

    ctx.strokeStyle = ink(0.12);
    ctx.beginPath();
    ctx.moveTo(0, top + 0.5);
    ctx.lineTo(w, top + 0.5);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(KEY_W - 0.5, top);
    ctx.lineTo(KEY_W - 0.5, h);
    ctx.stroke();
  }

  private drawFrame() {
    const { ctx, w } = this;
    const x0 = KEY_W + 0.5;
    const y0 = this.rollTop + 0.5;
    const y1 = this.rollBottom - 0.5;
    ctx.lineWidth = 1;
    ctx.strokeStyle = ink(0.09);
    ctx.strokeRect(x0, y0, w - KEY_W - 1, this.rollH - 1);
    // 第二道内框：让音区像一块小幅铜版画
    ctx.strokeStyle = ink(0.045);
    ctx.strokeRect(x0 + 4.5, y0 + 4.5, w - KEY_W - 10, this.rollH - 10);

    // 四角：内收的细金线括号 + 一枚小菱形（巴洛克画框的极简版）
    const L = 15;
    const gap = 6;
    const corners: [number, number, number, number][] = [
      [x0, y0, 1, 1],
      [w - 0.5, y0, -1, 1],
      [x0, y1, 1, -1],
      [w - 0.5, y1, -1, -1],
    ];
    ctx.strokeStyle = "rgba(197,160,89,0.45)";
    ctx.beginPath();
    for (const [x, y, sx, sy] of corners) {
      ctx.moveTo(x + sx * gap, y + sy * (gap + L));
      ctx.lineTo(x + sx * gap, y + sy * gap);
      ctx.lineTo(x + sx * (gap + L), y + sy * gap);
    }
    ctx.stroke();
    ctx.fillStyle = "rgba(197,160,89,0.6)";
    for (const [x, y, sx, sy] of corners) {
      diamond(ctx, x + sx * 3, y + sy * 3, 2.2);
      ctx.fill();
    }
  }

  /** 空工程时的提示：一块空白的谱面，而不是一片空画布 */
  private drawEmptyState() {
    const { ctx } = this;
    const cx = this.keyW + (this.w - this.keyW) / 2;
    const cy = (this.rollTop + this.rollBottom) / 2;
    ctx.save();
    ctx.fillStyle = "rgba(197,160,89,0.55)";
    diamond(ctx, cx, cy - 40, 3.2);
    ctx.fill();
    setFont(ctx, 27, FONT_DISPLAY, 400, 1.4);
    ctx.fillStyle = ink(0.44);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("A blank score", cx, cy + 2);
    setFont(ctx, 8.5, FONT_TEXT, 400, 3);
    ctx.fillStyle = ink(0.30);
    ctx.fillText("DROP A MIDI, AUDIO OR PROJECT FILE", cx, cy + 34);
    ctx.restore();
  }

  private drawMarquee() {    const d = this.drag;
    if (!d || d.kind !== "marquee" || !d.moved) return;
    const { ctx } = this;
    const x = Math.min(d.x0, d.x1);
    const y = Math.min(d.y0, d.y1);
    const w = Math.abs(d.x1 - d.x0);
    const h = Math.abs(d.y1 - d.y0);
    ctx.fillStyle = "rgba(197,160,89,0.07)";
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = "rgba(197,160,89,0.7)";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, w, h);
    ctx.setLineDash([]);
  }

  private drawCursorReadout() {
    const m = this.mouse;
    if (this.rulerH === 0 || this.drag) return; // 纯净模式 / 拖动中不画叠加信息
    if (!m || !this.inRoll(m.x, m.y)) return;
    const { ctx } = this;
    const v = this.v;
    const t = v.t0 + (m.x - this.keyW) / v.pps;
    const p = Math.floor(v.p0 - (m.y - this.rollTop) / v.ppp);
    if (p < 0 || p > 127) return;
    ctx.strokeStyle = ink(0.10);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(m.x) + 0.5, this.rollTop);
    ctx.lineTo(Math.round(m.x) + 0.5, this.rollBottom);
    ctx.moveTo(this.keyW, Math.round(m.y) + 0.5);
    ctx.lineTo(this.w, Math.round(m.y) + 0.5);
    ctx.stroke();
    setFont(ctx, 9, FONT_TEXT, 400, 1.1);
    ctx.fillStyle = ink(0.55);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(`${pitchName(p)} · ${Math.max(t, 0).toFixed(2)}s`, Math.min(m.x + 10, this.w - 96), Math.max(m.y - 8, this.rollTop + 12));
  }
}
