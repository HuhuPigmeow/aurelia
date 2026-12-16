import type { MidiData } from "./midi.ts";
import { secToTick } from "./midi.ts";

// 演奏页和弦识别（离线、事件分段、HMM 平滑）。
// 思路（参考 BACHI 的“边界感知”，但用规则代替神经网络）：
// 1. 事件分段：每个音的开始/结束时刻都是边界，两个边界之间发声的音不变；半拍的和弦切换自然落在边界上。
// 2. 每段把发声的音按力度×时长累加到 12 个音级上，段首刚起的音额外加权；打击乐（通道 9）不参与。
// 3. 旋律降权：段内音数足够，且最高音比次高音高出至少一个纯五度时，视为旋律，权重降到 0.35。
// 4. 对 12 根音 × 14 种和弦（含五度）+ “无和弦”打分（余弦相似度，低音加分）。
// 5. 用维特比算法在整首曲子上找最优和弦序列：换和弦要付出代价，小节线处代价更低；
//    证据太少的碎段（如 1/32 音符的空隙）不参与决策，沿用前后的和弦。
// 本模块不依赖 DOM 或 stats，可用 node 直接测试。

export const PC_NAMES = ["C", "C♯", "D", "E♭", "E", "F", "F♯", "G", "A♭", "A", "B♭", "B"];

export interface ChordQuality {
  suffix: string;
  /** 相对根音的半音数，根音为 0 */
  intervals: readonly number[];
}

// 越靠前越“简单”：同分时取靠前的（如无低音信息时 C6 与 Am7 同音，按根音顺序取 C6）
export const CHORD_QUALITIES: readonly ChordQuality[] = [
  { suffix: "", intervals: [0, 4, 7] },
  { suffix: "m", intervals: [0, 3, 7] },
  { suffix: "7", intervals: [0, 4, 7, 10] },
  { suffix: "maj7", intervals: [0, 4, 7, 11] },
  { suffix: "m7", intervals: [0, 3, 7, 10] },
  { suffix: "m7♭5", intervals: [0, 3, 6, 10] },
  { suffix: "dim", intervals: [0, 3, 6] },
  { suffix: "dim7", intervals: [0, 3, 6, 9] },
  { suffix: "aug", intervals: [0, 4, 8] },
  { suffix: "sus4", intervals: [0, 5, 7] },
  { suffix: "sus2", intervals: [0, 2, 7] },
  { suffix: "6", intervals: [0, 4, 7, 9] },
  { suffix: "m6", intervals: [0, 3, 7, 9] },
  { suffix: "5", intervals: [0, 7] }, // 五度（power chord），必须是最后一项
];
const POWER = CHORD_QUALITIES.length - 1;
const NQ = CHORD_QUALITIES.length;
/** 状态编号：root * NQ + quality；最后一个状态是“无和弦” */
export const NO_CHORD = 12 * NQ;
const NSTATES = NO_CHORD + 1;

export interface ChordResult {
  root: number; // 0–11
  quality: number; // CHORD_QUALITIES 下标
  bass: number; // 最低音的音级；未知为 -1
  name: string; // 如 "C"、"Am7"、"G7/B"
}

export interface BeatObservation {
  /**
   * 证据类型：normal = 正常；rest = 明确的休止（强烈倾向“无和弦”）；weak = 证据太少的碎段（不参与决策）。
   * 缺省为 normal。
   */
  evidence?: "normal" | "rest" | "weak";
  /** 12 个音级的聚合能量 */
  chroma: Float64Array;
  /** 本拍的低音音级（0–11），未知为 -1 */
  bass: number;
  /** 是否为小节第一拍 */
  downbeat: boolean;
  /** 是否落在拍子之间（半拍等弱位置）：换和弦代价更高。缺省为 false */
  offbeat?: boolean;
}

export interface ChordSegment {
  startTick: number;
  endTick: number;
  chord: ChordResult | null; // null = 无和弦
}

// ---- 参数（可调） ----
/** 发射概率的放大系数：余弦相似度每差 0.1，约差 1.2 nats */
const KAPPA = 12;
/** “无和弦”状态的相似度水平：只有和弦的相似度超过它才会被选中 */
const N_LEVEL = 0.65;
/** 只有这么多个明显的音级才判三和弦/七和弦（一个音不成和弦） */
const MIN_PCS = 2;
const BASS_BONUS = 0.05;
/** 五度和弦只有两个音，很容易“完美匹配”；扣一点，让有三音证据的三和弦优先 */
const POWER_PENALTY = 0.15;
/** 换和弦的代价（nats）；小节线处较低 */
const SWITCH = 2.5;
const DOWNBEAT_SWITCH = 1.5;
const OFFBEAT_SWITCH = 2.5;
/** 上下文：每段的音级能量里，加入前后 CONTEXT_BEATS 拍内相邻段的能量（权重 CONTEXT_WEIGHT），让分解和弦/琶音能凑齐和弦音 */
const CONTEXT_BEATS = 0.5;
const CONTEXT_WEIGHT = 0.35;
/** 无和弦（休止）与和弦之间切换的代价：休止之后的和弦不需要很多证据 */
const SWITCH_N = 1.0;
const ONSET_BONUS = 0.5;
/** 一段里的总证据（力度×拍数）低于此值，视为碎段不参与决策 */
const MIN_EVIDENCE = 0.2;
/** 短于这么多拍的空隙不算休止（连奏时音与音之间常有极短的空隙） */
const MIN_REST_BEATS = 0.125;
const MELODY_MIN_NOTES = 4;
const MELODY_GAP = 7;
const MELODY_WEIGHT = 0.35;

/** 状态 → 和弦（无和弦返回 null）。bass 决定是否标注转位 */
export function chordOfState(state: number, bass: number): ChordResult | null {
  if (state >= NO_CHORD) return null;
  const root = Math.floor(state / NQ);
  const quality = state % NQ;
  return { root, quality, bass, name: nameOf(root, quality, bass) };
}

function nameOf(root: number, quality: number, bass: number): string {
  const q = CHORD_QUALITIES[quality];
  const inversion = quality !== POWER && bass >= 0 && bass !== root && q.intervals.includes((bass - root + 12) % 12);
  return `${PC_NAMES[root]}${q.suffix}${inversion ? `/${PC_NAMES[bass]}` : ""}`;
}

/** 计算每个状态的发射值（对数概率的相对值） */
function emissions(obs: BeatObservation, out: Float64Array): void {
  if (obs.evidence === "weak") {
    out.fill(0); // 没有证据：所有状态等价，路径自然沿用上一个和弦
    return;
  }
  if (obs.evidence === "rest") {
    out.fill(0);
    out[NO_CHORD] = KAPPA * N_LEVEL;
    return;
  }
  const c = obs.chroma;
  let norm2 = 0;
  let max = 0;
  for (let i = 0; i < 12; i++) {
    norm2 += c[i] * c[i];
    if (c[i] > max) max = c[i];
  }
  const norm = Math.sqrt(norm2);
  let pcs = 0;
  for (let i = 0; i < 12; i++) if (max > 0 && c[i] >= max * 0.15) pcs++;
  for (let root = 0; root < 12; root++) {
    for (let q = 0; q < NQ; q++) {
      const iv = CHORD_QUALITIES[q].intervals;
      let cos = 0;
      if (norm > 0) {
        let dot = 0;
        for (const p of iv) dot += c[(root + p) % 12];
        cos = dot / (norm * Math.sqrt(iv.length));
      }
      let score = cos;
      if (obs.bass === root) score += BASS_BONUS;
      if (q === POWER) score -= POWER_PENALTY;
      if (q !== POWER && pcs < MIN_PCS) score = Math.min(score, N_LEVEL - 0.2); // 音太少不判三和弦
      out[root * NQ + q] = KAPPA * score;
    }
  }
  out[NO_CHORD] = KAPPA * N_LEVEL;
}

/**
 * 维特比解码：返回每一拍的状态。换和弦代价 SWITCH（小节线处 DOWNBEAT_SWITCH），停留无代价。
 */
export function decodeChords(obs: BeatObservation[]): Int32Array {
  const T = obs.length;
  const path = new Int32Array(T);
  if (T === 0) return path;
  const back = new Uint8Array(T * NSTATES); // 状态数 169 < 256
  let prev = new Float64Array(NSTATES);
  let cur = new Float64Array(NSTATES);
  const em = new Float64Array(NSTATES);
  emissions(obs[0], em);
  for (let s = 0; s < NSTATES; s++) prev[s] = em[s];
  for (let t = 1; t < T; t++) {
    emissions(obs[t], em);
    // 每个目标状态取三种来源的最大值：停留、从最好的和弦切换、从“无和弦”切换
    let bestChord = 0;
    for (let s = 1; s < NO_CHORD; s++) if (prev[s] > prev[bestChord]) bestChord = s;
    const chordSwitch = obs[t].downbeat ? DOWNBEAT_SWITCH : obs[t].offbeat ? OFFBEAT_SWITCH : SWITCH;
    const fromChord = prev[bestChord] - chordSwitch;
    const fromRest = prev[NO_CHORD] - SWITCH_N;
    for (let s = 0; s < NSTATES; s++) {
      let v = prev[s];
      let from = s;
      if (s === NO_CHORD) {
        const alt = prev[bestChord] - SWITCH_N;
        if (alt > v) {
          v = alt;
          from = bestChord;
        }
      } else {
        if (fromChord > v) {
          v = fromChord;
          from = bestChord;
        }
        if (fromRest > v) {
          v = fromRest;
          from = NO_CHORD;
        }
      }
      cur[s] = v + em[s];
      back[t * NSTATES + s] = from;
    }
    const tmp = prev;
    prev = cur;
    cur = tmp;
  }
  let s = 0;
  for (let k = 1; k < NSTATES; k++) if (prev[k] > prev[s]) s = k;
  for (let t = T - 1; t >= 0; t--) {
    path[t] = s;
    if (t > 0) s = back[t * NSTATES + s];
  }
  return path;
}

function addScaled(dst: Float64Array, src: Float64Array, k: number): void {
  for (let i = 0; i < 12; i++) dst[i] += src[i] * k;
}

/** 整首曲子的和弦时间线（按音符事件分段）。ticks 为 MIDI tick，不随 BPM 变化 */
export function analyzeChords(d: MidiData): ChordSegment[] {
  const ts = d.timeSigs[0] ?? { num: 4, den: 4 };
  const beatTicks = Math.max(1, Math.round((d.ppq * 4) / ts.den));
  const barTicks = beatTicks * Math.max(1, ts.num);
  const pitched = d.notes.filter((n) => n.channel !== 9 && n.durTick > 0);
  if (!pitched.length) return [];
  pitched.sort((a, b) => a.startTick - b.startTick);

  // 边界 = 所有音的开始和结束时刻；相邻边界之间发声的音固定不变
  const boundSet = new Set<number>();
  for (const n of pitched) {
    boundSet.add(n.startTick);
    boundSet.add(n.startTick + n.durTick);
  }
  const bounds = [...boundSet].sort((a, b) => a - b);

  const obs: BeatObservation[] = [];
  const spans: [number, number][] = [];
  let next = 0;
  let active: typeof pitched = [];
  for (let k = 0; k + 1 < bounds.length; k++) {
    const a = bounds[k];
    const b = bounds[k + 1];
    while (next < pitched.length && pitched[next].startTick <= a) active.push(pitched[next++]);
    active = active.filter((n) => n.startTick + n.durTick > a);
    const lenBeats = (b - a) / beatTicks;
    const chroma = new Float64Array(12);
    let bass = 128;
    let weight = 0;
    const items: { pitch: number; w: number }[] = [];
    for (const n of active) {
      const v = n.vel / 127;
      const w = v * (lenBeats + (n.startTick === a ? ONSET_BONUS : 0));
      items.push({ pitch: n.pitch, w });
      weight += v * lenBeats;
      if (n.pitch < bass) bass = n.pitch;
    }
    // 旋律降权（见文件头注释）
    if (items.length >= MELODY_MIN_NOTES) {
      let top = items[0];
      for (const it of items) if (it.pitch > top.pitch) top = it;
      let second = -1;
      const distinct = new Set<number>();
      for (const it of items) {
        distinct.add(it.pitch);
        if (it.pitch < top.pitch && it.pitch > second) second = it.pitch;
      }
      if (distinct.size >= MELODY_MIN_NOTES && top.pitch - second >= MELODY_GAP) top.w *= MELODY_WEIGHT;
    }
    for (const it of items) chroma[it.pitch % 12] += it.w;

    let evidence: BeatObservation["evidence"] = "normal";
    if (!active.length) evidence = lenBeats >= MIN_REST_BEATS ? "rest" : "weak";
    else if (weight < MIN_EVIDENCE) evidence = "weak";
    obs.push({ evidence, chroma, bass: bass < 128 ? bass % 12 : -1, downbeat: a % barTicks === 0, offbeat: a % beatTicks !== 0 });
    spans.push([a, b]);
  }

  // 上下文平滑：把前后一小段时间内相邻段的能量按较低权重加进来（琶音、分解和弦每段只有一两个和弦音）
  const ctx = Math.round(CONTEXT_BEATS * beatTicks);
  if (ctx > 0 && CONTEXT_WEIGHT > 0) {
    const own = obs.map((o) => o.chroma);
    for (let i = 0; i < obs.length; i++) {
      if (obs[i].evidence === "rest") continue;
      const c = Float64Array.from(own[i]);
      for (let j = i - 1; j >= 0 && spans[i][0] - spans[j][1] < ctx; j--) addScaled(c, own[j], CONTEXT_WEIGHT);
      for (let j = i + 1; j < obs.length && spans[j][0] - spans[i][1] < ctx; j++) addScaled(c, own[j], CONTEXT_WEIGHT);
      obs[i].chroma = c;
    }
  }

  const states = decodeChords(obs);
  const segments: ChordSegment[] = [];
  let i0 = 0;
  for (let i = 1; i <= obs.length; i++) {
    if (i < obs.length && states[i] === states[i0]) continue;
    segments.push({
      startTick: spans[i0][0],
      endTick: spans[i - 1][1],
      chord: chordOfState(states[i0], obs[i0].bass),
    });
    i0 = i;
  }
  return segments;
}

/**
 * 演奏页用的探测器：首次需要时分析整首曲子，之后查表。
 * 音符被编辑、撤销、导入后需调用 invalidate()，下一次 update 会重新分析。
 */
export class ChordDetector {
  private data: MidiData | null = null;
  private segments: ChordSegment[] | null = null;

  setData(d: MidiData | null) {
    this.data = d;
    this.segments = null;
  }

  invalidate() {
    this.segments = null;
  }

  /** t：播放位置（秒）。返回该时刻的和弦（无和弦为 null） */
  update(t: number): ChordResult | null {
    const d = this.data;
    if (!d) return null;
    if (!this.segments) this.segments = analyzeChords(d);
    const segs = this.segments;
    if (!segs.length) return null;
    const tick = secToTick(d, Math.max(0, t));
    let lo = 0;
    let hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].startTick <= tick) lo = mid;
      else hi = mid - 1;
    }
    const seg = segs[lo];
    return seg.startTick <= tick && tick < seg.endTick ? seg.chord : null;
  }
}
