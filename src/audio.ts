import type { MidiData } from "./midi.ts";
import { PianoSamples } from "./sampler.ts";

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

// ---------- 临时钢琴音色（纯合成，无采样）----------
// 思路：谐波丰富的波形（第 7 谐波被抑制，模仿琴槌击弦位置）+ 打击式包络（低音衰减慢、高音快，
// 松键时阻尼收音）+ 随力度/音高变化、随时间变暗的低通 + 极短的琴槌噪声。每个音两个略失谐的振荡器模拟多弦。

/** 1 秒白噪声（琴槌声、打击乐复用） */
export function makeNoise(ctx: BaseAudioContext): AudioBuffer {
  const buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1;
  return buf;
}

/** 钢琴味的谐波波形 */
export function makePianoWave(ctx: BaseAudioContext): PeriodicWave {
  const N = 24;
  const real = new Float32Array(N + 1);
  const imag = new Float32Array(N + 1);
  for (let k = 1; k <= N; k++) {
    let a = Math.exp(-(k - 1) * 0.3);
    if (k === 2) a *= 1.15;
    if (k % 7 === 0) a *= 0.12; // 琴槌击在弦的 1/7 处，第 7、14 谐波几乎消失
    imag[k] = a;
  }
  return ctx.createPeriodicWave(real, imag);
}

export interface VoiceResources {
  noise: AudioBuffer;
  wave: PeriodicWave;
}

export interface AudioTrack {
  name: string;
  buffer: AudioBuffer;
  dataUrl?: string;
}

function encodeBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

function decodeBase64(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

/**
 * 在时刻 t 起奏一个音。light=true 时用最省的版本（少量分音、无琴槌声），复音太多时使用。
 * 钢琴：按分音逐个合成——每个分音有自己的非谐频率（弦的刚性让高次分音偏高）、
 * 按琴槌击弦位置梳状衰减的幅度、以及「越高越快衰减」的时长，所以听起来不像一个持续音色块。
 * 返回主振荡器（用来统计发声数），打击乐返回 null。
 */
export function playNote(
  ctx: BaseAudioContext,
  dest: AudioNode,
  res: VoiceResources,
  n: { pitch: number; vel: number; channel: number; dur: number },
  t: number,
  light = false,
): OscillatorNode | null {
  const vn = n.vel / 127;
  const level = Math.pow(vn, 1.6);

  if (n.channel === 9) {
    // 打击乐：短噪声
    const g = ctx.createGain();
    g.connect(dest);
    const src = ctx.createBufferSource();
    src.buffer = res.noise;
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = n.pitch < 40 ? 80 : 3000;
    src.connect(hp).connect(g);
    g.gain.setValueAtTime(level * 0.25, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
    src.start(t);
    src.stop(t + 0.1);
    return null;
  }

  const freq = 440 * Math.pow(2, (n.pitch - 69) / 12);
  // 基音的自然衰减：低音长、高音短（pitch 36 ≈ 7s，60 ≈ 3.3s，84 ≈ 1.4s）
  const D = clamp(7.5 * Math.pow(2, -(n.pitch - 36) / 20), 0.9, 7);
  const peak = level * 0.22;
  const att = 0.004;
  const end = t + Math.max(n.dur, 0.05);
  const decayEnd = Math.max(t + att + 0.02, Math.min(end, t + D));
  const open = end > t + D; // 琴弦自然衰减还没完就松键：长一点的阻尼

  const out = ctx.createGain();
  out.connect(dest);

  // 发声体的一点点低通：削掉刺耳的高次分音，并且随衰减继续变暗
  const lp = ctx.createBiquadFilter();
  lp.type = "lowpass";
  lp.Q.value = 0.35;
  lp.frequency.setValueAtTime(Math.min(16000, freq * (10 + 14 * vn) + 1200), t);
  lp.frequency.exponentialRampToValueAtTime(Math.max(freq * 2.4, 700), decayEnd);
  lp.connect(out);

  // 分音数量：低音多、高音少；力度大时更亮
  const count = light ? 3 : clamp(Math.round(11 + 2 * vn - (n.pitch - 48) / 9), 5, 13);
  let main: OscillatorNode | null = null;
  for (let k = 1; k <= count; k++) {
    // 弦的刚性 → 分音偏高（非谐性）；B 随音高略增大
    const stretch = 0.00018 + Math.max(0, n.pitch - 48) * 0.000004;
    const fk = freq * k * Math.sqrt(1 + stretch * k * k);
    if (fk > 15000) break;
    // 琴槌击在弦长约 1/8 处：该处第 8、16… 分音被抵消
    const comb = 0.22 + 0.78 * Math.abs(Math.sin(Math.PI * k * 0.125));
    // 力度越大高次分音越多；越高的分音越弱
    const bright = Math.exp(-(k - 1) * (0.2 + 0.55 * (1 - vn)));
    const amp = k === 1 ? peak * (0.62 + 0.38 * vn) : (peak * comb * bright) / Math.pow(k, 0.32);
    // 越高越快衰减（钢琴最明显的特征之一）；衰减到 -40dB 为止，别像电子音那样一刀切
    const tau = Math.max(D / (1 + 0.5 * (k - 1)), 0.18);
    const hold = Math.min(tau, Math.max(decayEnd - (t + att), 0.02));
    const floor = Math.max(amp * 0.01, 1e-6);

    const o = ctx.createOscillator();
    o.type = "sine";
    o.frequency.value = fk;
    // 三根弦的微小失谐，让高音有一点「合唱」
    o.detune.value = k === 1 ? 1.6 : k === 2 ? -1.2 : 0;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(amp, t + att);
    g.gain.exponentialRampToValueAtTime(floor, t + att + hold);
    g.gain.setTargetAtTime(0, decayEnd, open ? 0.34 : 0.085);
    o.connect(g).connect(lp);
    o.start(t);
    o.stop(decayEnd + 1.8);
    if (!main) main = o;
  }
  if (!main) return null;

  // 琴槌敲击的木质噪声（很短，只在起音处）
  if (!light && n.pitch < 96) {
    const src = ctx.createBufferSource();
    src.buffer = res.noise;
    const bp = ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.value = clamp(freq * 4.5, 900, 5200);
    bp.Q.value = 0.8;
    const hg = ctx.createGain();
    hg.gain.setValueAtTime(level * 0.07, t);
    hg.gain.exponentialRampToValueAtTime(0.0001, t + 0.028);
    src.connect(bp).connect(hg).connect(dest);
    src.start(t);
    src.stop(t + 0.04);
  }
  return main;
}

function sameMask(a: boolean[] | null, b: boolean[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * 播放引擎：以 AudioContext 时钟为唯一时间基准。
 * - position：当前播放位置（秒），画面的播放线只读这个值。
 * - 没有音频轨时用临时钢琴音色发声；存在 WAV/MP3 轨时以音频驱动时间并只播放音频。
 */
export class Transport {
  data: MidiData | null = null;
  playing = false;

  private ctx: AudioContext | null = null;
  private comp!: DynamicsCompressorNode; // 总压缩器（destination 与录制共用）
  private out!: GainNode; // 总输出（经压缩器到 destination）
  private bus!: GainNode; // 当前这一次播放的音符总线，seek/pause 时整体淡出
  private res: VoiceResources | null = null;
  private active = 0; // 正在发声的音符数，太多时降级
  private offset = 0; // 开始播放时的位置（秒）
  private startCtx = 0; // 开始播放时的 AudioContext 时间（含 MIDI 延时；音频用 audioStartCtx）
  private schedFrom = 0; // 已调度到的曲内时间
  private timer = 0;
  private mutedTracks: boolean[] | null = null;
  private mutedAudioTracks: boolean[] | null = null;
  private audioTracks: AudioTrack[] = [];
  /** MIDI 整体延后几秒（音频不动）：用于音频有前奏、MIDI 从 0 开始的曲子 */
  midiDelay = 0;
  midiSoundEnabled = true;
  audioSoundEnabled = true;
  /** 内置音色只有 Salamander 采样钢琴（通道 10 仍用噪声打击乐） */
  private piano: PianoSamples | null = null;
  private previewBus: GainNode | null = null;
  private sources: AudioBufferSourceNode[] = []; // 当前这一次播放中的音频源（seek/pause 时整体停止）
  private recordDest: MediaStreamAudioDestinationNode | null = null;
  private analyser: AnalyserNode | null = null;
  private retiringBuses = new Set<GainNode>();
  private retiringSources = new Set<AudioBufferSourceNode>();
  /** 每个起奏时刻一条子总线：软跳转时只取消“还没响”的，已经在响的音保留自然收音 */
  private onsets: { bus: GainNode; at: number }[] = [];

  private static LOOKAHEAD = 0.25;
  private static SOFT_LEAD = 0.008; // 软跳转的提前量
  private static LEAD = 0.03; // 起播提前量，避免首音迟到（这段时间内播放线是静止的，别太长）

  /** 设置静音的轨道（按全局轨道下标）；null = 全部发声。播放中切换立即生效 */
  setMutedTracks(muted: boolean[] | null): void {
    const next = muted && muted.some(Boolean) ? [...muted] : null;
    if (sameMask(this.mutedTracks, next)) return;
    this.mutedTracks = next;
    if (this.playing) this.seek(this.position);
  }

  /** Audio-file mode remains audio-only by default; this switch can layer MIDI synth over it. */
  setMidiSoundEnabled(enabled: boolean): void {
    if (this.midiSoundEnabled === enabled) return;
    this.midiSoundEnabled = enabled;
    if (this.playing) this.seek(this.position);
  }

  /** 音频轨是否发声（MIDI 与音频各自独立开关） */
  setAudioSoundEnabled(enabled: boolean): void {
    if (this.audioSoundEnabled === enabled) return;
    this.audioSoundEnabled = enabled;
    if (this.playing) this.seek(this.position);
  }

  /** MIDI 整体延后播放（音频不动） */
  setMidiDelay(seconds: number): void {
    const next = Math.max(0, Math.min(120, Number.isFinite(seconds) ? seconds : 0));
    if (next === this.midiDelay) return;
    this.midiDelay = next;
    if (this.playing) this.seek(this.position);
  }

  /** 导出用：当前的开关与静音状态（导出的内容 = 用户实际听到的内容） */
  get playbackState() {
    return {
      midi: this.midiSoundEnabled,
      audio: this.audioSoundEnabled,
      mutedTracks: this.mutedTracks ? [...this.mutedTracks] : null,
      audioTracks: this.audioTracks.map((t, i) => ({ buffer: t.buffer, muted: !!this.mutedAudioTracks?.[i] })),
    };
  }

  get position(): number {
    if (!this.playing || !this.ctx) return this.offset;
    // 允许负值：MIDI 延时播放时位置从 -delay 起（音频最前），0 处才轮到 MIDI
    return this.offset + (this.ctx.currentTime - this.startCtx);
  }

  /** 播放终点（秒）：MIDI 为最后一个有音符的小节的末尾；有音频轨时取较长者 */
  /** MIDI 时间轴终点：播放线以 MIDI 乐曲终点为准。 */
  get midiEndTime(): number {
    return this.data?.endSec ?? 0;
  }

  /** 播放与音频轨道都结束时的终点（秒）。MIDI 延时播放时终点也顺延 */
  get endTime(): number {
    // 位置以 MIDI 时间轴为准：音频晚 delay 秒，所以它折回来的终点是 duration - delay
    return Math.max(this.data?.endSec ?? 0, ...this.audioTracks.map((t) => t.buffer.duration - this.midiDelay));
  }

  get duration(): number {
    return Math.max(this.data?.duration ?? 0, ...this.audioTracks.map((t) => t.buffer.duration));
  }

  async decodeAudioFile(file: File): Promise<AudioTrack> {
    this.ensureCtx();
    const bytes = await file.arrayBuffer();
    const buffer = await this.ctx!.decodeAudioData(bytes.slice(0));
    const mime = file.type || (/\.mp3$/i.test(file.name) ? "audio/mpeg" : "audio/wav");
    return { name: file.name, buffer, dataUrl: `data:${mime};base64,${encodeBase64(bytes)}` };
  }

  async decodeAudioDataUrl(name: string, dataUrl: string): Promise<AudioTrack> {
    this.ensureCtx();
    const comma = dataUrl.indexOf(",");
    if (comma < 0) throw new Error(`Invalid audio data: ${name}`);
    const buffer = await this.ctx!.decodeAudioData(decodeBase64(dataUrl.slice(comma + 1)));
    return { name, buffer, dataUrl };
  }

  setAudioTracks(tracks: AudioTrack[], muted: boolean[] | null = null): void {
    const pos = this.position;
    const hadAudio = this.audioTracks.length > 0;
    const hasAudio = tracks.length > 0;
    if (!hadAudio && hasAudio) this.midiSoundEnabled = false;
    else if (hadAudio && !hasAudio) this.midiSoundEnabled = true;
    const nextMuted = muted && muted.some(Boolean) ? [...muted] : null;
    const changed = this.audioTracks.length !== tracks.length
      || this.audioTracks.some((track, i) => track !== tracks[i])
      || !sameMask(this.mutedAudioTracks, nextMuted);
    this.audioTracks = [...tracks];
    this.mutedAudioTracks = nextMuted;
    if (changed && this.playing) this.seek(pos);
  }

  play(): void {
    if (this.playing || !this.data) return;
    this.ensureCtx();
    const ctx = this.ctx!;
    void ctx.resume();
    this.playing = true;
    // 位置本身从 -delay 起：起点越靠前，音符自然越晚发声，不需要在调度里再补延时
    this.startCtx = ctx.currentTime + Transport.LEAD;
    this.schedFrom = this.offset;
    this.bus = this.newBus();
    this.scheduleAudio();
    this.timer = window.setInterval(() => this.tick(), 25);
    this.tick();
  }

  pause(): void {
    if (!this.playing) return;
    this.offset = this.position;
    this.playing = false;
    window.clearInterval(this.timer);
    this.silence();
  }

  /** 立即停止并复位；切断当前和正在淡出的音频总线，连音符余音也一并消除。 */
  hardStop(): void {
    if (this.playing) {
      this.offset = this.position;
      this.playing = false;
      window.clearInterval(this.timer);
    }
    this.offset = this.minPosition;
    this.schedFrom = this.minPosition;
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const buses = new Set(this.retiringBuses);
    if (this.bus) buses.add(this.bus);
    const sources = new Set([...this.sources, ...this.retiringSources]);
    this.sources = [];
    this.onsets = [];
    this.retiringBuses.clear();
    this.retiringSources.clear();
    for (const bus of buses) {
      bus.gain.cancelScheduledValues(now);
      bus.gain.setValueAtTime(0, now);
      bus.disconnect();
    }
    for (const source of sources) {
      try {
        source.stop();
      } catch {
        /* 已经结束或尚未开始，忽略 */
      }
      source.disconnect();
    }
  }

  /** 已播完时把位置复位到开头（暂停状态下调用）；返回是否复位了 */
  rewindIfEnded(): boolean {
    // 用总时长（MIDI 与音频取较长者）判断是否已播完；只看 MIDI 会让纯音频工程每次都从头播
    if (this.playing || this.offset < this.endTime) return false;
    this.offset = this.minPosition;
    return true;
  }

  toggle(): void {
    if (this.playing) this.pause();
    else {
      this.rewindIfEnded();
      this.play();
    }
  }

  /**
   * 播放中的“软跳转”（固定分页翻页时跳到下一页首音用）：已经在响的音不断，只取消尚未发声的预调度，
   * 再从新位置继续调度。比 seek 少一次整体淡出和起播空档，听感连续。
   * 有音频轨时音频源必须重新起播，退回普通 seek。
   */
  jump(t: number): void {
    t = Math.max(0, t);
    if (!this.playing || !this.ctx || this.audioTracks.length) return this.seek(t);
    const now = this.ctx.currentTime;
    const keep: typeof this.onsets = [];
    for (const o of this.onsets) {
      if (o.at > now) {
        o.bus.gain.setTargetAtTime(0, now, 0.004);
        window.setTimeout(() => o.bus.disconnect(), 100);
      } else keep.push(o);
    }
    this.onsets = keep;
    this.offset = t;
    this.startCtx = now + Transport.SOFT_LEAD;
    this.schedFrom = t;
    this.tick();
  }

  /** 最小可到 -midiDelay（音频最前），最大到终点 */
  get minPosition(): number {
    return -Math.max(0, this.midiDelay);
  }

  seek(t: number): void {
    t = Math.max(this.minPosition, t);
    if (this.playing) {
      this.silence();
      this.offset = t;
      this.startCtx = this.ctx!.currentTime + Transport.LEAD;
      this.schedFrom = t;
      this.bus = this.newBus();
      this.scheduleAudio();
    } else {
      this.offset = t;
    }
  }

  // ---------- 内部 ----------
  private ensureCtx(): void {
    if (this.ctx) return;
    const ctx = new AudioContext();
    const comp = ctx.createDynamicsCompressor();
    // 默认压缩器（-24dB / 12:1）对钢琴太狠，会把中频压扁、瞬态吃掉；这里放软，只做防削波
    comp.threshold.value = -12;
    comp.knee.value = 24;
    comp.ratio.value = 4;
    comp.attack.value = 0.006;
    comp.release.value = 0.25;
    this.comp = comp;
    this.out = ctx.createGain();
    this.out.gain.value = 0.8;
    this.out.connect(comp).connect(ctx.destination);
    // 频谱用：从压缩后的总线分出一个分析器（经 0 增益节点接到 destination，保证被处理）
    const an = ctx.createAnalyser();
    an.fftSize = 1024;
    an.smoothingTimeConstant = 0.85;
    const silent = ctx.createGain();
    silent.gain.value = 0;
    comp.connect(an);
    an.connect(silent).connect(ctx.destination);
    this.analyser = an;
    this.ctx = ctx;
    this.res = { noise: makeNoise(ctx), wave: makePianoWave(ctx) };
  }

  /** 演奏页频谱用：压缩后的总线分析器（首次调用会建上下文） */
  getAnalyser(): AnalyserNode {
    this.ensureCtx();
    return this.analyser!;
  }

  /** 录屏用：把压缩后的总线再引一路给 MediaRecorder（不出声也照样有电平） */
  getRecordStream(): MediaStream {
    this.ensureCtx();
    // 每次录制都新建一个 destination：音轨的时间轴从创建那一刻算起，
    // 复用旧节点会让音轨带着「已经流过的时间」进录音，导致音频比画面早
    this.releaseRecordStream();
    const dest = this.ctx!.createMediaStreamDestination();
    this.comp.connect(dest);
    this.recordDest = dest;
    return dest.stream;
  }

  /** 录制结束后断开并停掉音轨，下一次录制重新建节点 */
  releaseRecordStream(): void {
    const dest = this.recordDest;
    if (!dest) return;
    this.recordDest = null;
    try {
      this.comp.disconnect(dest);
    } catch {
      /* 已经断开 */
    }
    for (const track of dest.stream.getTracks()) track.stop();
  }

  /** 预加载采样钢琴；返回是否可用 */
  async ensurePiano(onProgress?: (loaded: number, total: number) => void): Promise<boolean> {
    this.ensureCtx();
    if (!this.piano) this.piano = new PianoSamples(this.ctx!);
    if (this.piano.ready) return true;
    return this.piano.load((p) => onProgress?.(p.loaded, p.total));
  }

  /** 起一个试听音，返回它的总线（调用方负责收尾） */
  private previewVoice(pitch: number, velocity: number, dur: number): GainNode {
    this.ensureCtx();
    const ctx = this.ctx!;
    void ctx.resume();
    const bus = ctx.createGain();
    bus.connect(this.out);
    const t = ctx.currentTime + 0.004;
    const v = Math.max(0.01, Math.min(1, velocity / 127));
    const piano = this.piano?.ready ? this.piano : null;
    if (piano) piano.play(bus, pitch, v, t, t + dur);
    return bus;
  }

  /** 按住左侧琴键的试听：换键时先收掉上一个，松手由 stopPreview 收 */
  preview(pitch: number, velocity: number): void {
    this.stopPreview();
    this.previewBus = this.previewVoice(pitch, velocity, 12);
  }

  /** 新增音符时的短试听：0.9 秒后自己收尾 */
  audition(pitch: number, velocity: number, dur = 0.9): void {
    const bus = this.previewVoice(pitch, velocity, dur);
    window.setTimeout(() => bus.disconnect(), (dur + 1.5) * 1000);
  }

  stopPreview(): void {
    const bus = this.previewBus;
    if (!bus || !this.ctx) return;
    this.previewBus = null;
    bus.gain.setTargetAtTime(0, this.ctx.currentTime, 0.05);
    window.setTimeout(() => bus.disconnect(), 600);
  }

  /**
   * 确保 AudioContext 已经在跑。录屏前必须调用：被挂起的上下文在恢复前不产生任何音频帧，
   * 片头那半秒静音就不会被录进音轨，成片会整体早半秒。
   */
  async ensureRunning(): Promise<void> {
    this.ensureCtx();
    if (this.ctx!.state === "running") return;
    try {
      await this.ctx!.resume();
    } catch {
      /* 没有用户手势时可能被拒绝，播放时还会再试一次 */
    }
  }

  private newBus(): GainNode {
    const g = this.ctx!.createGain();
    g.connect(this.out);
    return g;
  }

  /** 让已调度、正在响的音符和音频快速淡出，随后停止并释放这一次播放的音频源 */
  private silence(): void {
    if (!this.ctx || !this.bus) return;
    const old = this.bus;
    const oldSources = this.sources;
    this.sources = [];
    this.onsets = [];
    this.retiringBuses.add(old);
    for (const source of oldSources) this.retiringSources.add(source);
    old.gain.setTargetAtTime(0, this.ctx.currentTime, 0.015);
    window.setTimeout(() => {
      old.disconnect();
      this.retiringBuses.delete(old);
      for (const src of oldSources) {
        try {
          src.stop();
        } catch {
          /* 已经结束或从未开始，忽略 */
        }
        src.disconnect();
        this.retiringSources.delete(src);
      }
    }, 300);
  }

  private tick(): void {
    const d = this.data;
    if (!d || !this.playing) return;
    const horizon = this.position + Transport.LOOKAHEAD;
    if (!this.midiSoundEnabled) {
      this.schedFrom = horizon;
      return;
    }
    const notes = d.notes;
    // 二分：首个 start >= schedFrom
    let lo = 0;
    let hi = notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (notes[mid].start < this.schedFrom) lo = mid + 1;
      else hi = mid;
    }
    const ctx = this.ctx!;
    // 丢掉早已响完的子总线（最长的自然衰减约 10 秒）
    while (this.onsets.length && this.onsets[0].at < ctx.currentTime - 12) this.onsets.shift()!.bus.disconnect();
    let curStart = -1;
    let curBus: GainNode = this.bus;
    for (let i = lo; i < notes.length && notes[i].start < horizon; i++) {
      const n = notes[i];
      if (this.mutedTracks && this.mutedTracks[n.track]) continue;
      const at = this.startCtx + (n.start - this.offset);
      if (n.start !== curStart) {
        curStart = n.start;
        curBus = ctx.createGain();
        curBus.connect(this.bus);
        this.onsets.push({ bus: curBus, at });
      }
      // 内置音色只有采样钢琴：通道 9 用噪声打击乐，其余走 Salamander；采样没就绪时这一批先不出声
      if (!this.midiSoundEnabled) continue;
      const o = n.channel === 9
        ? playNote(ctx, curBus, this.res!, n, at, this.active > 24)
        : this.piano?.ready
          ? this.piano.play(curBus, n.pitch, n.vel / 127, at, at + Math.max(n.dur, 0.05))
          : null;
      if (o) {
        this.active++;
        o.onended = () => this.active--;
      }
    }
    this.schedFrom = horizon;
  }

  private scheduleAudio(): void {
    if (!this.ctx || !this.bus || !this.playing || !this.audioSoundEnabled) return;
    // 延时播放时，音频内容比 MIDI 时间轴晚 delay 秒：从开头起播保留前奏（offset=0 不加），
    // 中途 seek / 续播则要往前多走 delay，才能和 MIDI 重新对齐

    for (let i = 0; i < this.audioTracks.length; i++) {
      const track = this.audioTracks[i];
      if (this.mutedAudioTracks?.[i]) continue;
      const from = this.offset + Math.max(0, this.midiDelay);
      if (from >= track.buffer.duration) continue;
      const src = this.ctx.createBufferSource();
      src.buffer = track.buffer;
      src.connect(this.bus);
      src.start(this.startCtx, from);
      this.sources.push(src);
    }
  }
}
