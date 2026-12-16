// 舞台录制：把演奏页的两块画布（音符卷帘 + 右侧统计面板）合成到一张画布，
// 再用 WebCodecs 逐帧编码视频、离线渲染的音频编码成 AAC，最后由 mp4-muxer 自己封装 MP4。
// 这样音视频的时间戳都由我们自己给（同一套 clock 起点），不再依赖 MediaRecorder 的封装，
// 从根上避免「画面比音频晚」。
import { Muxer, ArrayBufferTarget } from "mp4-muxer";
import { paintPaperOpaque } from "./theme.ts";

export interface StageSource {
  roll: HTMLCanvasElement;
  stats: HTMLCanvasElement | null;
  /** 兜底用（没有 WebCodecs 时走 MediaRecorder） */
  audio: MediaStream;
  /** 离线渲染整曲音频：返回 48k 立体声 PCM 缓冲（没有声音时返回 null） */
  renderAudio?: () => Promise<AudioBuffer | null>;
  /** 片头静音秒数（与视频静止时长一致） */
  leader?: number;
}

export interface RecordedVideo {
  blob: Blob;
  mime: string;
  ext: "mp4" | "webm";
  width: number;
  height: number;
}

const SAMPLE_RATE = 48000;

/** 优先 MP4（Chromium 126+ 支持 H.264/AAC），不支持时退回 WebM */
export function pickVideoMime(): { mime: string; ext: "mp4" | "webm" } {
  const candidates: { mime: string; ext: "mp4" | "webm" }[] = [
    { mime: "video/mp4;codecs=avc1.4d002a,mp4a.40.2", ext: "mp4" },
    { mime: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", ext: "mp4" },
    { mime: "video/mp4", ext: "mp4" },
    { mime: "video/webm;codecs=vp9,opus", ext: "webm" },
    { mime: "video/webm;codecs=vp8,opus", ext: "webm" },
    { mime: "video/webm", ext: "webm" },
  ];
  if (typeof MediaRecorder === "undefined") return candidates[candidates.length - 1];
  for (const c of candidates) if (MediaRecorder.isTypeSupported(c.mime)) return c;
  return candidates[candidates.length - 1];
}

export const canRecord = () =>
  typeof MediaRecorder !== "undefined" && typeof HTMLCanvasElement.prototype.captureStream === "function";

export const canUseWebCodecs = () =>
  typeof VideoEncoder !== "undefined" && typeof AudioEncoder !== "undefined" && typeof VideoFrame !== "undefined";

/** 面板真的在屏幕上吗（canvas 是 position:fixed，offsetParent 恒为 null） */
const visibleBox = (el: HTMLCanvasElement | null): DOMRect | null => {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) return null;
  if (getComputedStyle(el).display === "none") return null;
  return r;
};

/** 合成画布的像素尺寸：按设备像素取，最高 3840 宽，宽高取偶数（H.264 要求） */
export function stageSize(roll: HTMLCanvasElement, stats: HTMLCanvasElement | null, maxWidth = 3840) {
  const r = roll.getBoundingClientRect();
  const s = visibleBox(stats);
  const cssW = Math.max(1, Math.round(r.width + (s?.width ?? 0)));
  const cssH = Math.max(1, Math.round(r.height));
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const scale = Math.min(dpr, maxWidth / cssW);
  const width = Math.max(2, Math.round((cssW * scale) / 2) * 2);
  const height = Math.max(2, Math.round((cssH * scale) / 2) * 2);
  return { width, height, cssW, cssH, scale: width / cssW };
}

export class StageRecorder {
  private canvas = document.createElement("canvas");
  private ctx: CanvasRenderingContext2D;
  private source: StageSource;
  private fps: number;
  private raf = 0;
  private lastDraw = 0;
  private size = { width: 0, height: 0, cssW: 0, cssH: 0, scale: 1 };

  // WebCodecs 路径
  private target: ArrayBufferTarget | null = null;
  private muxer: Muxer<ArrayBufferTarget> | null = null;
  private videoEncoder: VideoEncoder | null = null;
  private startedAt = 0;
  private frameIndex = 0;
  private encodeError: Error | null = null;
  /** 真正开始播放的时刻（相对录制开始，秒）：音频前导静音就用它，保证音画同一基准 */
  private playOffset: number | null = null;
  /** 与录制并行跑的离线音频渲染 */
  private audioPromise: Promise<AudioBuffer | null> | null = null;

  // MediaRecorder 兜底
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private done: Promise<RecordedVideo> | null = null;
  private videoTrack: CanvasCaptureMediaStreamTrack | null = null;
  private stream: MediaStream | null = null;
  private mime = { mime: "video/webm", ext: "webm" as "mp4" | "webm" };

  constructor(source: StageSource, fps = 60) {
    this.source = source;
    this.fps = fps;
    this.ctx = this.canvas.getContext("2d", { alpha: false })!;
  }

  /** main 在 transport.play() 前调用：记下播放起点，音频离线渲染按这个补静音 */
  markPlayStart(): void {
    this.playOffset = this.startedAt ? (performance.now() - this.startedAt) / 1000 : (this.source.leader ?? 1);
  }

  get recording(): boolean {
    return this.videoEncoder !== null || this.recorder?.state === "recording";
  }

  /** 用 WebCodecs 自封装 MP4；不满足条件时返回 false，走 MediaRecorder 兜底 */
  async canUseCodecs(): Promise<boolean> {
    if (!canUseWebCodecs()) return false;
    this.size = stageSize(this.source.roll, this.source.stats);
    const candidates = ["avc1.640033", "avc1.4d002a", "avc1.42E01E"];
    for (const codec of candidates) {
      try {
        const res = await VideoEncoder.isConfigSupported({
          codec,
          width: this.size.width,
          height: this.size.height,
          framerate: this.fps,
          bitrate: 20_000_000,
        });
        if (res.supported) return true;
      } catch {
        /* 继续试下一个 */
      }
    }
    return false;
  }

  start(): void {
    if (this.recording) return;
    this.size = stageSize(this.source.roll, this.source.stats);
    this.canvas.width = this.size.width;
    this.canvas.height = this.size.height;
    this.paintFrame();
    if (canUseWebCodecs()) {
      void this.startCodecs();
    } else {
      this.startMediaRecorder();
    }
  }

  private async startCodecs(): Promise<void> {
    try {
      this.target = new ArrayBufferTarget();
      const hasAudio = !!this.source.renderAudio;
      this.muxer = new Muxer({
        target: this.target,
        video: {
          codec: "avc",
          width: this.size.width,
          height: this.size.height,
          frameRate: this.fps,
        },
        audio: hasAudio ? { codec: "aac", sampleRate: SAMPLE_RATE, numberOfChannels: 2 } : undefined,
        fastStart: "in-memory",
        // 第一帧的时间戳通常不是精确 0（编码器/时钟有几毫秒余量），让它自动归零
        firstTimestampBehavior: "offset",
      });
      const codec = await this.pickCodec();
      this.videoEncoder = new VideoEncoder({
        output: (chunk, meta) => this.muxer?.addVideoChunk(chunk, meta),
        error: (err) => {
          this.encodeError = err;
        },
      });
      this.videoEncoder.configure({
        codec,
        width: this.size.width,
        height: this.size.height,
        framerate: this.fps,
        // 码率封顶：以前按 w*h*fps*0.12 算，4K 会到 60Mbps，硬件编码器跟不上、播放完还要排很久队
        bitrate: Math.min(16_000_000, Math.round(this.size.width * this.size.height * this.fps * 0.05)),
        // realtime 让编码器优先跟速，排队积压时自动丢帧而不是无限堆积
        latencyMode: "realtime",
        // 优先用硬件编码器（没有硬件时会退回软件编码，配合 realtime 丢帧也不会堆积）
        hardwareAcceleration: "prefer-hardware",
      });
      this.startedAt = performance.now();
      this.frameIndex = 0;
      this.encodeFrame();
      // 离线音频渲染与录制并行：录完后不用再从零渲染整首曲子
      if (this.source.renderAudio && !this.audioPromise) {
        this.audioPromise = this.source.renderAudio().catch(() => null);
      }
      const loop = () => {
        if (!this.videoEncoder) return;
        const now = performance.now();
        if (now - this.lastDraw >= 1000 / this.fps - 4) {
          this.lastDraw = now;
          this.paintFrame();
          this.encodeFrame();
        }
        this.raf = requestAnimationFrame(loop);
      };
      this.raf = requestAnimationFrame(loop);
    } catch (err) {
      this.encodeError = err as Error;
      this.videoEncoder = null;
      this.muxer = null;
      this.startMediaRecorder();
    }
  }

  private async pickCodec(): Promise<string> {
    const candidates = ["avc1.640033", "avc1.4d002a", "avc1.42E01E"];
    for (const codec of candidates) {
      try {
        const res = await VideoEncoder.isConfigSupported({
          codec,
          width: this.size.width,
          height: this.size.height,
          framerate: this.fps,
          bitrate: 8_000_000,
        });
        if (res.supported) return codec;
      } catch {
        /* 下一个 */
      }
    }
    return "avc1.42E01E";
  }

  /** 把当前合成画面编码成一帧；时间戳完全来自录制开始的那只 clock */
  private encodeFrame(): void {
    const enc = this.videoEncoder;
    if (!enc) return;
    const now = performance.now();
    // 背压：编码器积压超过 4 帧就跳过这一帧，避免播放完还要慢慢排队
    if (enc.encodeQueueSize > 4) return;
    const frame = new VideoFrame(this.canvas, {
      timestamp: Math.round((now - this.startedAt) * 1000),
      duration: Math.round(1e6 / this.fps),
    });
    // 每两秒一个关键帧，方便播放器拖动
    enc.encode(frame, { keyFrame: this.frameIndex % (this.fps * 2) === 0 });
    frame.close();
    this.frameIndex++;
  }

  private startMediaRecorder(): void {
    this.mime = pickVideoMime();
    this.chunks = [];
    this.stream = this.canvas.captureStream(0);
    this.videoTrack = (this.stream.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack) ?? null;
    this.videoTrack?.requestFrame();
    for (const track of this.source.audio.getAudioTracks()) this.stream.addTrack(track);
    const types = this.mime.mime ? { mimeType: this.mime.mime } : undefined;
    this.recorder = new MediaRecorder(this.stream, { ...types, videoBitsPerSecond: 20_000_000 });
    this.done = new Promise((resolve, reject) => {
      const rec = this.recorder!;
      rec.ondataavailable = (e) => {
        if (e.data && e.data.size) this.chunks.push(e.data);
      };
      rec.onerror = (e) => reject(new Error(String((e as ErrorEvent).error ?? "Recorder failed")));
      rec.onstop = () => {
        const blob = new Blob(this.chunks, { type: this.mime.mime || "video/webm" });
        resolve({ blob, ...this.mime, width: this.size.width, height: this.size.height });
      };
      rec.start(1000);
    });
    const loop = () => {
      if (!this.recorder) return;
      const now = performance.now();
      if (now - this.lastDraw >= 1000 / this.fps - 4) {
        this.lastDraw = now;
        this.paintFrame();
        this.videoTrack?.requestFrame();
      }
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  /** 合成一帧：纸底 + 卷帘画布 + 统计画布 */
  private paintFrame() {
    const { ctx } = this;
    const { roll, stats } = this.source;
    const rr = roll.getBoundingClientRect();
    const sr = visibleBox(stats);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.size.width, this.size.height);
    ctx.setTransform(this.size.scale, 0, 0, this.size.scale, 0, 0);
    paintPaperOpaque(ctx, this.size.cssW, this.size.cssH, rr.left, rr.top);
    ctx.drawImage(roll, 0, 0, rr.width, rr.height);
    if (sr) ctx.drawImage(stats!, rr.width, 0, sr.width, sr.height);
  }

  /** 停止并返回视频；未在录制时返回 null */
  async stop(): Promise<RecordedVideo | null> {
    if (this.videoEncoder && this.muxer && this.target) {
      cancelAnimationFrame(this.raf);
      const tStop = performance.now();
      // 停止前把最后一帧（含后来才归零的动画）也推给编码器
      this.paintFrame();
      this.encodeFrame();
      const vid = this.videoEncoder;
      this.videoEncoder = null;
      try {
        await vid.flush();
      } catch {
        /* 忽略 */
      }
      vid.close();
      if (this.encodeError) throw this.encodeError;
      const tFlush = performance.now();
      await this.encodeAudio();
      const tAudio = performance.now();
      this.muxer.finalize();
      const tEnd = performance.now();
      console.info(`[record] flush=${Math.round(tFlush - tStop)}ms audio=${Math.round(tAudio - tFlush)}ms finalize=${Math.round(tEnd - tAudio)}ms`);
      const blob = new Blob([this.target.buffer], { type: "video/mp4" });
      this.muxer = null;
      this.target = null;
      return { blob, mime: "video/mp4", ext: "mp4", width: this.size.width, height: this.size.height };
    }

    if (!this.recorder) return null;
    cancelAnimationFrame(this.raf);
    const rec = this.recorder;
    this.recorder = null;
    if (rec.state !== "inactive") rec.stop();
    const result = await this.done!;
    for (const track of this.stream?.getVideoTracks() ?? []) track.stop();
    this.stream = null;
    this.videoTrack = null;
    return result;
  }

  /** 离线渲染整曲音频 → AAC；片头补与视频等长的静音，保证两边从同一时刻开始 */
  private async encodeAudio(): Promise<void> {
    const render = this.source.renderAudio;
    if (!render || !this.muxer) return;
    const t0 = performance.now();
    let buffer: AudioBuffer | null = null;
    try {
      buffer = await (this.audioPromise ?? render());
    } catch {
      buffer = null;
    }
    if (!buffer) return;
    const tRender = performance.now();
    const leaderFrames = Math.round((this.playOffset ?? this.source.leader ?? 0) * SAMPLE_RATE);
    const totalFrames = leaderFrames + buffer.length;
    const encoder = new AudioEncoder({
      output: (chunk, meta) => this.muxer?.addAudioChunk(chunk, meta),
      error: () => {
        /* 音频编码失败不影响视频 */
      },
    });
    encoder.configure({
      codec: "mp4a.40.2",
      sampleRate: SAMPLE_RATE,
      numberOfChannels: 2,
      bitrate: 192_000,
    });
    const CHUNK = 1024;
    const left = buffer.getChannelData(0);
    const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
    for (let i = 0; i < totalFrames; i += CHUNK) {
      const n = Math.min(CHUNK, totalFrames - i);
      const data = new Float32Array(n * 2);
      for (let k = 0; k < n; k++) {
        const src = i + k - leaderFrames;
        const l = src >= 0 && src < left.length ? left[src] : 0;
        const r = src >= 0 && src < right.length ? right[src] : 0;
        data[k] = l;
        data[n + k] = r;
      }
      const ad = new AudioData({
        format: "f32-planar",
        sampleRate: SAMPLE_RATE,
        numberOfFrames: n,
        numberOfChannels: 2,
        timestamp: Math.round((i * 1e6) / SAMPLE_RATE),
        data,
      });
      encoder.encode(ad);
      ad.close();
    }
    try {
      await encoder.flush();
    } catch {
      /* 忽略 */
    }
    encoder.close();
    console.info(`[record] render=${Math.round(tRender - t0)}ms aac=${Math.round(performance.now() - tRender)}ms`);
  }
}
