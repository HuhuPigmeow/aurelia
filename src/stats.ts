import type { MidiData, Note } from "./midi.ts";
import { T, FONT_DISPLAY, FONT_TEXT, paintPaper, setFont, diamond, clamp, renderScale, ink, isDark, paper } from "./theme.ts";

// 演奏页右侧统计面板：五度圈（当前发声的音级 + 全曲调性）与音高雷达（最近一段时间的音级能量）。
// 视觉：羊皮纸底 + 香槟金细环 + 小金点；当前调性用极克制的金色发光。

const PC_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];
const FIFTHS_LABELS = ["C", "G", "D", "A", "E", "B", "F♯", "D♭", "A♭", "E♭", "B♭", "F"];

// Krumhansl-Kessler 调性轮廓，用来估计全曲的调
const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/** 五度圈上的第 i 格对应的音级 */
const fifthsPc = (i: number) => (i * 7) % 12;

export interface KeyEstimate {
  tonic: number;
  minor: boolean;
  name: string;
}

/** 在 t 时刻正在发声的音符（二分定位 + maxNoteDur 回看） */
export function activeAt(d: MidiData, t: number, fn: (n: Note) => void): void {
  const notes = d.notes;
  const from = t - d.maxNoteDur;
  let lo = 0;
  let hi = notes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (notes[mid].start < from) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < notes.length; i++) {
    const n = notes[i];
    if (n.start > t) break;
    if (n.start + n.dur > t && n.channel !== 9) fn(n);
  }
}

/** 按时值×力度统计音级分布，再用 KK 轮廓估计调；没有音符返回 null */
export function estimateKey(d: MidiData): KeyEstimate | null {
  const hist = new Array<number>(12).fill(0);
  let total = 0;
  for (const n of d.notes) {
    if (n.channel === 9) continue;
    const w = Math.max(n.dur, 0.02) * (n.vel / 127);
    hist[n.pitch % 12] += w;
    total += w;
  }
  if (total <= 0) return null;
  const corr = (prof: number[], shift: number) => {
    let mx = 0;
    let mp = 0;
    for (let i = 0; i < 12; i++) {
      mx += hist[i];
      mp += prof[i];
    }
    mx /= 12;
    mp /= 12;
    let num = 0;
    let dx = 0;
    let dp = 0;
    for (let i = 0; i < 12; i++) {
      const x = hist[(i + shift) % 12] - mx;
      const p = prof[i] - mp;
      num += x * p;
      dx += x * x;
      dp += p * p;
    }
    return dx > 0 && dp > 0 ? num / Math.sqrt(dx * dp) : -1;
  };
  let best = { tonic: 0, minor: false, r: -2 };
  for (let s = 0; s < 12; s++) {
    const a = corr(KK_MAJOR, s);
    if (a > best.r) best = { tonic: s, minor: false, r: a };
    const b = corr(KK_MINOR, s);
    if (b > best.r) best = { tonic: s, minor: true, r: b };
  }
  return { tonic: best.tonic, minor: best.minor, name: `${PC_NAMES[best.tonic]} ${best.minor ? "minor" : "major"}` };
}

export class StatsPanel {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private data: MidiData | null = null;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private key: KeyEstimate | null = null;
  private fast = new Float32Array(12); // 五度圈：快起快落
  private slow = new Float32Array(12); // 雷达：最近一小段时间的平均
  private scale = 1; // 雷达归一化尺度（缓慢回落，避免形状忽大忽小）
  private last = 0;
  private target = new Float32Array(12);
  private showFifths = true;
  private showRadar = true;
  private chordText = "";
  private chordEnabled = true;
  /** 教会调式标签（演奏页设置里打开时显示在五度圈圆心下方，不再单独占一条栏） */
  private modeText = "";
  /** 音频频谱（演奏页底部）：有音频轨时才显示 */
  private analyser: AnalyserNode | null = null;
  private spectrumData = new Uint8Array(0);
  private spectrumOn = false;
  /** 离线导出时直接喂频谱数据（没有 AnalyserNode 可用） */
  private spectrumOverride: Uint8Array | null = null;
  /** 上一次布局算出的和弦块顶端（录制/调试用） */
  chordTop = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d")!;
    new ResizeObserver(() => this.resize()).observe(canvas);
  }

  setData(d: MidiData) {
    this.data = d;
    this.refreshKey();
  }

  setOptions(showFifths: boolean, showRadar: boolean) {
    this.showFifths = showFifths;
    this.showRadar = showRadar;
    this.paint();
  }

  /** 和弦名（画在面板底部，位置固定；没有和弦时只是文字为空） */
  setChord(text: string) {
    if (text === this.chordText) return;
    this.chordText = text;
    this.paint();
  }

  setChordEnabled(on: boolean) {
    if (on === this.chordEnabled) return;
    this.chordEnabled = on;
    this.paint();
  }

  /** 教会调式（空字符串 = 不显示） */
  setMode(text: string) {
    if (text === this.modeText) return;
    this.modeText = text;
    this.paint();
  }

  /** 频谱：传入总线分析器；on=false 时整块隐藏（不占版面） */
  setSpectrum(analyser: AnalyserNode | null, on: boolean) {
    this.analyser = analyser;
    if (this.spectrumData.length !== (analyser?.frequencyBinCount ?? 0)) {
      this.spectrumData = new Uint8Array(analyser?.frequencyBinCount ?? 0);
    }
    if (on === this.spectrumOn) return;
    this.spectrumOn = on;
    this.paint();
  }

  /** 指数平滑是否已经落回零：录制收尾等「所有动态静止」时用 */
  /** 离线导出：直接给定频谱柱（0..255），不经过 AnalyserNode */
  setSpectrumBands(bands: Uint8Array | null, on: boolean) {
    this.spectrumOverride = bands;
    this.spectrumOn = on;
  }

  isSettled(): boolean {
    for (let i = 0; i < 12; i++) if (this.fast[i] > 0.005 || this.slow[i] > 0.005) return false;
    return true;
  }

  /** 音符集合变了（导入/编辑/撤销）后重新估计调性 */
  refreshKey() {
    this.key = this.data ? estimateKey(this.data) : null;
    this.paint();
  }

  /** 字体载入后等外部时机重绘 */
  refresh() {
    this.paint();
  }

  private resize() {
    const r = this.canvas.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return;
    this.dpr = renderScale(r.width, r.height);
    this.w = r.width;
    this.h = r.height;
    this.canvas.width = Math.round(r.width * this.dpr);
    this.canvas.height = Math.round(r.height * this.dpr);
    this.paint();
  }

  /** 每帧调用：用播放位置更新能量并重绘 */
  draw(t: number, now: number) {
    const dt = this.last ? clamp((now - this.last) / 1000, 0, 0.1) : 0;
    this.last = now;
    this.target.fill(0);
    if (this.data) activeAt(this.data, t, (n) => (this.target[n.pitch % 12] += n.vel / 127));
    const up = 1 - Math.exp(-dt / 0.04);
    const down = 1 - Math.exp(-dt / 0.28);
    const slow = 1 - Math.exp(-dt / 0.9);
    let peak = 0;
    for (let i = 0; i < 12; i++) {
      const tg = Math.min(this.target[i], 1.5);
      this.fast[i] += (tg - this.fast[i]) * (tg > this.fast[i] ? up : down);
      this.slow[i] += (this.target[i] - this.slow[i]) * slow;
      peak = Math.max(peak, this.slow[i]);
    }
    this.scale = Math.max(1, peak, this.scale - dt * 0.4);
    this.paint();
  }

  private paint() {
    if (!this.w) return;
    const { ctx, w, h } = this;
    const rect = this.canvas.getBoundingClientRect();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    // 与卷帘画布共用同一张羊皮纸（按窗口坐标对齐，看不出接缝）
    paintPaper(ctx, w, h, rect.left, rect.top);

    // 左侧分隔线：一条发丝线 + 一条更淡的金线
    ctx.strokeStyle = T.ink09;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0.5, 0);
    ctx.lineTo(0.5, h);
    ctx.stroke();
    ctx.strokeStyle = "rgba(197,160,89,0.14)";
    ctx.beginPath();
    ctx.moveTo(3.5, 0);
    ctx.lineTo(3.5, h);
    ctx.stroke();

    const padTop = 36;
    const padBottom = 42;
    const spectrumH = this.spectrumOn ? 96 : 0;
    const area = Math.max(h - padTop - padBottom - spectrumH, 240);
    const cx = w / 2;
    const capH = 26; // 每个圆上方的标题占位
    const chordH = 104; // 和弦块（标题 + 名字）的固定高度：有没有和弦名都占同样位置

    const circles = (this.showFifths ? 1 : 0) + (this.showRadar ? 1 : 0);
    if (!circles && !this.chordEnabled) return;
    this.chordTop = -1;

    // 圆的半径：先受面板宽度限制，其次保证上下还有呼吸空间
    const widthCap = this.showFifths && this.showRadar
      ? Math.min((w - 64) / 2, (w - 76) / 2)
      : this.showFifths ? (w - 64) / 2 : (w - 76) / 2;
    const fixedH = circles * capH + (this.chordEnabled ? chordH : 0);
    const R = clamp(Math.min(widthCap, (area - fixedH) / (2 * circles + 1.2 * Math.max(0, circles + (this.chordEnabled ? 1 : 0) - 1))), 46, 132);

    const content = 2 * R * circles + fixedH;
    const slack = Math.max(area - content, 0);
    // 两个圆之间留得开一点，和弦则贴着雷达下方（原来和弦被按到面板最底部，离得太远）
    const gapCircle = clamp(slack * 0.58, 28, 250);
    const gapChord = clamp(slack * 0.3, 26, 150);
    const gaps = Math.max(0, circles + (this.chordEnabled ? 1 : 0) - 1);
    const total = content + gapCircle * Math.max(0, gaps - (this.chordEnabled ? 1 : 0)) + gapChord * (this.chordEnabled && circles ? 1 : 0);
    // 频谱固定在面板顶部（五度圈上方），其余内容整体下移
    let y = padTop + spectrumH + Math.max((area - total) / 2, 0);

    const place = (draw: (cy: number, r: number) => void) => {
      const cy = y + capH + R;
      draw(cy, R);
      y = cy + R;
    };
    if (this.showFifths) {
      place((cy, r) => this.drawFifths(cx, cy, Math.min(r, (w - 64) / 2)));
      y += gapCircle;
    }
    if (this.showRadar) {
      place((cy, r) => this.drawRadar(cx, cy, Math.min(r, (w - 76) / 2)));
      y += this.chordEnabled ? gapChord : 0;
    } else if (this.showFifths) {
      y += 0;
    }
    if (this.chordEnabled) {
      this.chordTop = y;
      this.drawChord(cx, y);
    }
    // 频谱画在面板顶部（五度圈上方）
    if (this.spectrumOn) this.drawSpectrum(cx, padTop + 8, w - 56);
  }

  /** 和弦名：标题（— CHORD —）位置固定，名字在标题下方固定槽位，出没都不改变标题位置 */
  private drawChord(cx: number, top: number) {
    const { ctx } = this;
    const capY = top + 10;
    setFont(ctx, 8.5, FONT_DISPLAY, 500, 3.2);
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    const label = "CHORD";
    ctx.fillStyle = T.goldDeep;
    ctx.fillText(label, cx, capY);
    const tw = ctx.measureText(label).width;
    ctx.strokeStyle = T.gold45;
    ctx.lineWidth = 1;
    const lineW = 18;
    const gap = 10;
    ctx.beginPath();
    ctx.moveTo(cx - tw / 2 - gap - lineW, capY - 3);
    ctx.lineTo(cx - tw / 2 - gap, capY - 3);
    ctx.moveTo(cx + tw / 2 + gap, capY - 3);
    ctx.lineTo(cx + tw / 2 + gap + lineW, capY - 3);
    ctx.stroke();

    if (!this.chordText) return;
    setFont(ctx, 42, FONT_DISPLAY, 400, 1.8);
    ctx.fillStyle = T.ink;
    ctx.fillText(this.chordText, cx, capY + 48);
  }

  /** 音频频谱：暗金细柱，和五度圈/雷达同一套颜色，底部一条发丝基线 */
  private drawSpectrum(cx: number, top: number, width: number) {
    const { ctx } = this;
    this.caption("AUDIO SPECTRUM", cx, top);
    const an = this.analyser;
    if (!this.spectrumOverride && (!an || !an.frequencyBinCount)) return;
    let data: Uint8Array;
    if (this.spectrumOverride) {
      data = this.spectrumOverride;
    } else {
      if (this.spectrumData.length !== an!.frequencyBinCount) this.spectrumData = new Uint8Array(an!.frequencyBinCount);
      data = this.spectrumData;
      an!.getByteFrequencyData(this.spectrumData);
    }
    const bars = 40;
    const gap = 2;
    const left = cx - width / 2;
    const barW = Math.max(1.5, (width - gap * (bars - 1)) / bars);
    const base = top + 66;
    const maxH = 48;
    const n = data.length;
    ctx.strokeStyle = "rgba(197,160,89,0.22)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, Math.round(base) + 0.5);
    ctx.lineTo(left + width, Math.round(base) + 0.5);
    ctx.stroke();
    // 对数分频：低频占更多柱子，看起来才像音乐频谱
    for (let i = 0; i < bars; i++) {
      const from = Math.max(0, Math.floor(Math.pow(n, i / bars)) - 1);
      const to = Math.max(from, Math.floor(Math.pow(n, (i + 1) / bars)) - 1);
      let v = 0;
      for (let b = from; b <= to && b < n; b++) v = Math.max(v, data[b]);
      const level = Math.pow(v / 255, 1.3);
      const hh = Math.max(0.8, level * maxH);
      ctx.fillStyle = `rgba(166,128,58,${(0.22 + level * 0.55).toFixed(3)})`;
      ctx.fillRect(left + i * (barW + gap), base - hh, barW, hh);
    }
  }

  private caption(text: string, cx: number, y: number) {
    const { ctx } = this;
    setFont(ctx, 8.5, FONT_DISPLAY, 500, 3.2);
    const width = ctx.measureText(text).width;
    ctx.fillStyle = T.ink42;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(text, cx, y);
    ctx.fillStyle = T.gold45;
    diamond(ctx, cx - width / 2 - 14, y - 3, 2.2);
    ctx.fill();
    diamond(ctx, cx + width / 2 + 14, y - 3, 2.2);
    ctx.fill();
  }

  private drawFifths(cx: number, cy: number, R: number) {
    const { ctx } = this;
    this.caption("CIRCLE OF FIFTHS", cx, cy - R - 24);

    // 两道金色细环
    ctx.lineWidth = 1;
    ctx.strokeStyle = "rgba(197,160,89,0.55)";
    ctx.beginPath();
    ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = "rgba(197,160,89,0.20)";
    ctx.beginPath();
    ctx.arc(cx, cy, R * 0.66, 0, Math.PI * 2);
    ctx.stroke();

    // 12 等分的极短刻度（贴着外环，像钟表刻度）
    const angle = (i: number) => ((i - 0.5) / 12) * Math.PI * 2 - Math.PI / 2;
    const mid = (i: number) => (i / 12) * Math.PI * 2 - Math.PI / 2;
    ctx.strokeStyle = "rgba(197,160,89,0.18)";
    ctx.beginPath();
    for (let i = 0; i < 12; i++) {
      const a = angle(i);
      ctx.moveTo(cx + Math.cos(a) * (R - 9), cy + Math.sin(a) * (R - 9));
      ctx.lineTo(cx + Math.cos(a) * (R - 2), cy + Math.sin(a) * (R - 2));
    }
    ctx.stroke();

    const keyIndex = this.key ? (this.key.tonic * 7) % 12 : -1;

    // 当前调性：非常克制的金色发光 + 一小段金色弧
    if (this.key) {
      const a = mid(keyIndex);
      const gx = cx + Math.cos(a) * R;
      const gy = cy + Math.sin(a) * R;
      const glow = ctx.createRadialGradient(gx, gy, 0, gx, gy, 15);
      glow.addColorStop(0, "rgba(197,160,89,0.18)");
      glow.addColorStop(0.55, "rgba(197,160,89,0.06)");
      glow.addColorStop(1, "rgba(197,160,89,0)");
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(gx, gy, 15, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(197,160,89,0.9)";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(cx, cy, R, a - 0.24, a + 0.24);
      ctx.stroke();
      ctx.lineWidth = 1;
    }

    // 每个音级一枚小金点：发声时略微变大、变亮
    for (let i = 0; i < 12; i++) {
      const e = clamp(this.fast[fifthsPc(i)], 0, 1);
      const a = mid(i);
      const x = cx + Math.cos(a) * R;
      const y = cy + Math.sin(a) * R;
      const r = 1.6 + e * 2.4;
      if (e > 0.04) {
        ctx.save();
        ctx.shadowColor = "rgba(197,160,89,0.75)";
        ctx.shadowBlur = 8 + e * 8;
        ctx.fillStyle = `rgba(197,160,89,${0.45 + e * 0.5})`;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      } else {
        ctx.fillStyle = "rgba(197,160,89,0.45)";
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }

      // 音名标签落在两环之间，像表盘上的刻字
      const lx = cx + Math.cos(a) * (R * 0.845);
      const ly = cy + Math.sin(a) * (R * 0.845);
      setFont(ctx, 9.5, FONT_TEXT, i === keyIndex ? 500 : 400, 0.4);
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineWidth = 3;
      ctx.strokeStyle = paper(0.9);
      ctx.strokeText(FIFTHS_LABELS[i], lx, ly);
      ctx.fillStyle = i === keyIndex ? T.ink70 : e > 0.2 ? T.ink55 : T.ink42;
      ctx.fillText(FIFTHS_LABELS[i], lx, ly);
    }

    // 当前和弦：把发声音级连成多边形（画在内环上，避免压到外圈的音名）
    const pts: [number, number][] = [];
    for (let i = 0; i < 12; i++) {
      if (this.fast[fifthsPc(i)] > 0.18) {
        const a = mid(i);
        pts.push([cx + Math.cos(a) * R * 0.66, cy + Math.sin(a) * R * 0.66]);
      }
    }
    if (pts.length >= 2) {
      ctx.strokeStyle = "rgba(197,160,89,0.42)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      ctx.stroke();
      ctx.fillStyle = "rgba(197,160,89,0.05)";
      ctx.fill();
    }

    // 圆心：一枚小徽章（把和弦线挡在徽章外），内写调性
    const medR = R * 0.46;
    const med = ctx.createRadialGradient(cx, cy - medR * 0.3, medR * 0.1, cx, cy, medR);
    if (isDark()) {
      med.addColorStop(0, "#2a261f");
      med.addColorStop(1, "#1d1a15");
    } else {
      med.addColorStop(0, "#fdfcf9");
      med.addColorStop(1, "#f7f4ec");
    }
    ctx.beginPath();
    ctx.arc(cx, cy, medR, 0, Math.PI * 2);
    ctx.fillStyle = med;
    ctx.fill();
    ctx.strokeStyle = "rgba(197,160,89,0.22)";
    ctx.lineWidth = 1;
    ctx.stroke();

    if (this.key) {
      setFont(ctx, 37, FONT_DISPLAY, 400, 1);
      ctx.fillStyle = T.ink;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(PC_NAMES[this.key.tonic], cx, cy - 8);
      setFont(ctx, 7.5, FONT_TEXT, 400, 3);
      ctx.fillStyle = T.ink42;
      ctx.fillText(this.key.minor ? "MINOR" : "MAJOR", cx, cy + 17);
      // 教会调式：直接写在圆心（以前是顶栏下面单独一条 34px 的空白栏）
      if (this.modeText) {
        setFont(ctx, 7.5, FONT_TEXT, 400, 2.2);
        ctx.fillStyle = T.goldDeep;
        ctx.fillText(this.modeText.toUpperCase(), cx, cy + 34);
      }
    } else {
      setFont(ctx, 10, FONT_TEXT, 400, 2.4);
      ctx.fillStyle = T.ink32;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("NO KEY", cx, cy);
    }
  }

  private drawRadar(cx: number, cy: number, R: number) {
    const { ctx } = this;
    this.caption("PITCH RADAR", cx, cy - R - 32);
    const ang = (i: number) => (i / 12) * Math.PI * 2 - Math.PI / 2;

    // 同心十二边形
    ctx.lineWidth = 1;
    for (const f of [0.34, 0.67, 1]) {
      ctx.beginPath();
      for (let i = 0; i < 12; i++) {
        const x = cx + Math.cos(ang(i)) * R * f;
        const y = cy + Math.sin(ang(i)) * R * f;
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = f === 1 ? ink(0.13) : ink(0.07);
      ctx.stroke();
    }
    // 辐条
    ctx.strokeStyle = ink(0.05);
    ctx.beginPath();
    for (let i = 0; i < 12; i++) {
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(ang(i)) * R, cy + Math.sin(ang(i)) * R);
    }
    ctx.stroke();

    // 音名
    setFont(ctx, 8.5, FONT_TEXT, 400, 0.4);
    ctx.fillStyle = T.ink42;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < 12; i++) {
      const x = cx + Math.cos(ang(i)) * (R + 15);
      const y = cy + Math.sin(ang(i)) * (R + 15);
      ctx.fillText(PC_NAMES[i], x, y);
    }

    // 当前能量多边形
    ctx.beginPath();
    for (let i = 0; i < 12; i++) {
      const v = Math.sqrt(clamp(this.slow[i] / this.scale, 0, 1)); // 开方让小能量也看得见
      const x = cx + Math.cos(ang(i)) * R * v;
      const y = cy + Math.sin(ang(i)) * R * v;
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    ctx.closePath();
    ctx.fillStyle = "rgba(197,160,89,0.09)";
    ctx.fill();
    ctx.strokeStyle = "rgba(197,160,89,0.5)";
    ctx.lineWidth = 1;
    ctx.stroke();

    // 顶点的小金点
    for (let i = 0; i < 12; i++) {
      const v = Math.sqrt(clamp(this.slow[i] / this.scale, 0, 1));
      if (v < 0.06) continue;
      ctx.fillStyle = `rgba(197,160,89,${0.35 + v * 0.55})`;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(ang(i)) * R * v, cy + Math.sin(ang(i)) * R * v, 1.4 + v * 1.4, 0, Math.PI * 2);
      ctx.fill();
    }

    // 圆心
    ctx.fillStyle = "rgba(197,160,89,0.55)";
    ctx.beginPath();
    ctx.arc(cx, cy, 1.4, 0, Math.PI * 2);
    ctx.fill();
  }
}
