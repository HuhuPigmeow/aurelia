// Salamander Grand Piano V3 采样播放器（30 个根音 × 4 个力度层）。
// 采样来自 Alexander Holm 的 Salamander Grand Piano V3（CC BY 3.0），
// 原集每小三度一个根音、16 个力度层；这里取 30 个根音 × 4 层（v2/v6/v10/v14），
// 播放时按音高选最近根音变速（最大 ±1.5 半音）、按力度选层，层内再用增益微调。
// 为控制内存，解码后统一转单声道、截到 5 秒并做淡出（低音的余韵足够，且不影响起音）。

export interface PianoRoot {
  /** MIDI 音高 */
  midi: number;
  /** 文件名前缀，如 A0 / C#4 用 # 表示 */
  name: string;
}

/** 30 个根音：A0 起，每小三度一个，到 C8 */
export const PIANO_ROOTS: PianoRoot[] = [
  { midi: 21, name: "A0" },
  { midi: 24, name: "C1" },
  { midi: 27, name: "D#1" },
  { midi: 30, name: "F#1" },
  { midi: 33, name: "A1" },
  { midi: 36, name: "C2" },
  { midi: 39, name: "D#2" },
  { midi: 42, name: "F#2" },
  { midi: 45, name: "A2" },
  { midi: 48, name: "C3" },
  { midi: 51, name: "D#3" },
  { midi: 54, name: "F#3" },
  { midi: 57, name: "A3" },
  { midi: 60, name: "C4" },
  { midi: 63, name: "D#4" },
  { midi: 66, name: "F#4" },
  { midi: 69, name: "A4" },
  { midi: 72, name: "C5" },
  { midi: 75, name: "D#5" },
  { midi: 78, name: "F#5" },
  { midi: 81, name: "A5" },
  { midi: 84, name: "C6" },
  { midi: 87, name: "D#6" },
  { midi: 90, name: "F#6" },
  { midi: 93, name: "A6" },
  { midi: 96, name: "C7" },
  { midi: 99, name: "D#7" },
  { midi: 102, name: "F#7" },
  { midi: 105, name: "A7" },
  { midi: 108, name: "C8" },
];

/** 从 Salamander 的 16 个力度层里取的 4 层（越往后越响） */
export const PIANO_LAYERS = [2, 6, 10, 14];

/** 解码后每层保留的长度（秒）与淡出时长：不截的话 641 个原始采样太长，内存吃不消 */
const KEEP_SECONDS = 5;
const FADE_SECONDS = 0.4;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 最近的根音 + 需要的变速比；小三度一个根音，所以拉伸不超过 ±1.5 半音 */
export function nearestRoot(pitch: number): { index: number; rate: number } {
  const p = clamp(Math.round(pitch), 0, 127);
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < PIANO_ROOTS.length; i++) {
    const d = Math.abs(PIANO_ROOTS[i].midi - p);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return { index: best, rate: Math.pow(2, (p - PIANO_ROOTS[best].midi) / 12) };
}

/** 力度 → 层下标 + 层内位置（0..1，用来在层与层之间平滑增益） */
export function layerFor(velocity: number): { index: number; t: number } {
  const v = clamp(Math.round(velocity), 1, 127);
  const band = 127 / PIANO_LAYERS.length;
  const index = Math.min(PIANO_LAYERS.length - 1, Math.floor((v - 1) / band));
  const t = clamp(((v - 1) - index * band) / band, 0, 1);
  return { index, t };
}

export interface PianoProgress {
  loaded: number;
  total: number;
}

export class PianoSamples {
  readonly total = PIANO_ROOTS.length * PIANO_LAYERS.length;
  loaded = 0;
  /** 中间力度层齐了就当作可用（其余层在后台补齐） */
  ready = false;
  lastError = "";

  private ctx: BaseAudioContext;
  private baseUrl: string;
  private buffers: (AudioBuffer | null)[][] = PIANO_ROOTS.map(() => PIANO_LAYERS.map(() => null));
  /** 每个（根音 × 力度层）的响度补偿：原始录音各音区 / 各层电平不齐，统一到同一档 */
  private trims: number[][] = PIANO_ROOTS.map(() => PIANO_LAYERS.map(() => 1));
  private pending: Promise<boolean> | null = null;

  constructor(ctx: BaseAudioContext, baseUrl = "/piano/v3/") {
    this.ctx = ctx;
    this.baseUrl = baseUrl;
  }

  get progress(): PianoProgress {
    return { loaded: this.loaded, total: this.total };
  }

  /** 已解码的层是否齐（后台补层用的判断） */
  get complete(): boolean {
    return this.loaded === this.total;
  }

  /** 先加载中间层（能尽快出声），其余层随后在后台补齐 */
  load(onProgress?: (p: PianoProgress) => void): Promise<boolean> {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      const middle = Math.floor(PIANO_LAYERS.length / 2);
      try {
        await Promise.all(PIANO_ROOTS.map((root, i) => this.fetchLayer(root, i, middle, onProgress)));
        this.balance();
        this.ready = true;
      } catch (err) {
        this.lastError = (err as Error).message;
        this.pending = null;
        return false;
      }
      const rest: Promise<void>[] = [];
      for (let l = 0; l < PIANO_LAYERS.length; l++) {
        if (l === middle) continue;
        PIANO_ROOTS.forEach((root, i) => rest.push(this.fetchLayer(root, i, l, onProgress).catch(() => undefined)));
      }
      await Promise.all(rest);
      this.balance();
      this.pending = null;
      return true;
    })();
    return this.pending;
  }

  private async fetchLayer(root: PianoRoot, ri: number, li: number, onProgress?: (p: PianoProgress) => void) {
    // 文件名里的 # 换成 s（D#1 → Ds1）：URL 片段分隔符会让请求落到 index.html
    const file = `${root.name.replace("#", "s")}v${PIANO_LAYERS[li]}.ogg`;
    const res = await fetch(`${this.baseUrl}${file}`);
    if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
    const raw = await this.ctx.decodeAudioData(await res.arrayBuffer());
    this.buffers[ri][li] = this.shrink(raw);
    this.loaded++;
    onProgress?.(this.progress);
  }

  /** 单声道化 + 截到 KEEP_SECONDS + 末尾淡出（原始采样 3–25 秒，128 个全留着太占内存） */
  private shrink(raw: AudioBuffer): AudioBuffer {
    const rate = raw.sampleRate;
    const len = Math.min(raw.length, Math.floor(rate * KEEP_SECONDS));
    const out = this.ctx.createBuffer(1, Math.max(1, len), rate);
    const dst = out.getChannelData(0);
    const left = raw.getChannelData(0);
    const right = raw.numberOfChannels > 1 ? raw.getChannelData(1) : left;
    for (let i = 0; i < len; i++) dst[i] = (left[i] + right[i]) * 0.5;
    const fade = Math.min(Math.floor(rate * FADE_SECONDS), len);
    for (let i = 0; i < fade; i++) dst[len - 1 - i] *= i / fade;
    return out;
  }

  /** 响度对齐：原始录音的每个音区、每个力度层电平都不太一样，统一按 RMS 归到同一档，再用层增益还原动态 */
  private balance() {
    const rms: number[][] = PIANO_ROOTS.map((_, i) =>
      PIANO_LAYERS.map((__, l) => {
        const buf = this.buffers[i][l];
        if (!buf) return 0;
        const ch = buf.getChannelData(0);
        const n = Math.min(ch.length, Math.floor(buf.sampleRate * 0.8));
        let sum = 0;
        for (let k = 0; k < n; k++) sum += ch[k] * ch[k];
        return Math.sqrt(sum / Math.max(1, n));
      }),
    );
    const valid = rms.flat().filter((r) => r > 1e-5).sort((a, b) => a - b);
    if (!valid.length) return;
    const median = valid[Math.floor(valid.length / 2)];
    this.trims = rms.map((row) => row.map((r) => (r > 1e-5 ? clamp(median / r, 0.4, 4.5) : 1)));
  }

  /** 力度层的固定增益：保证「轻层确实轻、响层确实响」，不受录音电平偶然波动影响 */
  private static LAYER_GAIN = [0.42, 0.68, 0.95, 1.2];

  /** 最近可用层的缓冲：目标层还没加载完时退回中间层 */
  private pickBuffer(ri: number, li: number): { buffer: AudioBuffer; layer: number } | null {
    const layers = this.buffers[ri];
    const order = [li, Math.floor(PIANO_LAYERS.length / 2), 0, PIANO_LAYERS.length - 1, 1, 2];
    for (const l of order) {
      const buf = layers[l];
      if (buf) return { buffer: buf, layer: l };
    }
    return null;
  }

  /** 立即（在已调度的时间点）起奏；采样没准备好时返回 null，由调用方退回合成音色 */
  play(dest: AudioNode, pitch: number, vel: number, start: number, end: number): AudioBufferSourceNode | null {
    if (!this.ready) return null;
    const { index, rate } = nearestRoot(pitch);
    const { index: layerIndex, t } = layerFor(vel * 127);
    const picked = this.pickBuffer(index, layerIndex);
    if (!picked) return null;

    const src = this.ctx.createBufferSource();
    src.buffer = picked.buffer;
    src.playbackRate.value = rate;
    // 层已经定好力度，层内再用很小的增益抹平台阶
    const layerGain = PianoSamples.LAYER_GAIN[picked.layer] ?? 1;
    const level = this.trims[index][picked.layer] * layerGain * (0.92 + 0.16 * t);
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(level, start + 0.004);
    const off = Math.max(start + 0.06, end);
    gain.gain.setValueAtTime(level, off);
    gain.gain.setTargetAtTime(0, off, 0.11); // 制音器落下
    src.connect(gain).connect(dest);
    src.start(start);
    src.stop(off + 0.9);
    return src;
  }
}
