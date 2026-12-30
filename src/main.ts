import "./titlebar.ts";
import { createEmptyProject, parseMidiFile, appendFile, removeFile, setTempos, secToTick, tickToSec, ParsedFile, FileInfo, Note, TrackInfo, TimeSig, reserveFileIdsAfter } from "./midi.ts";
import { PianoRoll, trackColorCss, Mode, RollViewState, PerformanceOptions } from "./roll.ts";
import { History } from "./history.ts";
import { AudioTrack, Transport } from "./audio.ts";
import { StatsPanel } from "./stats.ts";
import { ChordDetector } from "./chord.ts";
import { installPaperBackground, setTheme, themeMode, ThemeMode } from "./theme.ts";
import { AudioWaveform } from "./roll.ts";
import { encodeMidi } from "./midi-export.ts";
import { canRecord, pickVideoMime, StageRecorder } from "./record.ts";
import { renderPieceToBuffer, renderPieceToWav } from "./export-audio.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

// 窗口在 tauri.conf 里是先隐藏的：首帧画好再显示，避免原生窗口先闪一帧白底。
// 兜底定时器放在最前面，就算后面的初始化出错，窗口也一定会露出来。
const nativeWindow = (
  window as unknown as { __TAURI__?: { window?: { getCurrentWindow(): { show(): Promise<void> } } } }
).__TAURI__?.window?.getCurrentWindow();
const revealWindow = () => void nativeWindow?.show().catch(() => {});
requestAnimationFrame(() => requestAnimationFrame(revealWindow));
window.setTimeout(revealWindow, 1500);
const roll = new PianoRoll($("roll") as HTMLCanvasElement);
const transport = new Transport();
const stats = new StatsPanel($("stats") as HTMLCanvasElement);
const chord = new ChordDetector();
let shownChord = "";
/** 只在文字变化时才重绘（每帧调用）：统计面板与卷帘各有一处绘制 */
function setChordLabel(text: string) {
  if (text === shownChord) return;
  shownChord = text;
  stats.setChord(text);
  roll.setChord(text);
}
try {
  const saved = localStorage.getItem("br.performance");
  if (saved) {
    roll.setPerformanceOptions(JSON.parse(saved) as Partial<PerformanceOptions>);
    localStorage.setItem("br.performance", JSON.stringify(roll.performanceOptions));
  }
} catch { /* keep original defaults */ }
stats.setOptions(roll.performanceOptions.showFifths, roll.performanceOptions.showRadar);
document.body.classList.toggle("no-stats", !roll.performanceOptions.showFifths && !roll.performanceOptions.showRadar);
stats.setChordEnabled(roll.performanceOptions.showChord);
syncChordPlacement();
const history = new History();

// 工程常驻：导入 = 往里追加文件（可撤销），撤销到底就回到空工程
const data = createEmptyProject();
roll.setData(data);
stats.setData(data);
chord.setData(data);
transport.data = data;

const status = $("status");
const trackBox = $("tracks");
const fileInput = $<HTMLInputElement>("file");
const timeEl = $("time");
const playBtn = $("btn-play");
const resetBtn = $("btn-reset");
const midiSoundBtn = $<HTMLButtonElement>("btn-midi-sound");
const audioSoundBtn = $<HTMLButtonElement>("btn-audio-sound");
let page: Mode = "edit";
let audioTracks: AudioTrack[] = [];
const mutedAudioTracks = new Set<AudioTrack>();
let currentProjectName = "Untitled";
const sessionTitle = $("session-title");

function setSessionTitle(name: string) {
  const clean = name.replace(/\.(brp|alp)$/i, "").replace(/[\\/:*?"<>|]/g, " ").trim();
  currentProjectName = clean || "Untitled";
  sessionTitle.textContent = currentProjectName;
  document.title = `${currentProjectName} — Aurelia`;
}

interface BrpProject {
  version: 1;
  name: string;
  midi: {
    ppq: number;
    files: FileInfo[];
    tracks: TrackInfo[];
    notes: Note[];
    tempos: { tick: number; uspq: number }[];
    timeSigs: TimeSig[];
  };
  audio: { name: string; dataUrl: string }[];
  view: RollViewState;
  shownFiles: string[];
  playhead: number;
  /** MIDI 延时（秒 + 拍数两种记法都存，重新导入后与保存时完全一致） */
  timing?: { midiDelay: number; midiDelayBeats: number };
}

/**
 * 关掉启动页（本次运行内有效；不再写进 localStorage，下次启动仍回首页）。
 * 首页 → 钢琴卷帘有一段过渡：卡片边框向四周扩散、文字淡出，随后卷帘出现、
 * 小菱形先于项目名浮现。卷帘 ↔ 演奏页不做动画。
 */
function dismissStartup() {
  if (document.body.classList.contains("started")) return;
  const hint = document.getElementById("hint");
  const box = hint?.querySelector<HTMLElement>(".box");
  const veil = hint?.querySelector<HTMLElement>(".veil");
  if (!hint || !box || !veil) {
    document.body.classList.add("started");
    return;
  }
  const r = box.getBoundingClientRect();
  Object.assign(veil.style, {
    left: `${r.left}px`,
    top: `${r.top}px`,
    width: `${r.width}px`,
    height: `${r.height}px`,
  });
  hint.classList.add("leaving");
  requestAnimationFrame(() => {
    Object.assign(veil.style, {
      left: "-6vmax",
      top: "-6vmax",
      width: "calc(100vw + 12vmax)",
      height: "calc(100vh + 12vmax)",
    });
  });
  window.setTimeout(() => {
    document.body.classList.add("started");
    document.body.classList.add("reveal");
    window.setTimeout(() => document.body.classList.remove("reveal"), 1400);
  }, 520);
}
// 清掉旧版本记住的「已关闭启动页」，保证升级后第一次启动也回到首页
try {
  localStorage.removeItem("br.started");
} catch {
  /* 存储不可用时忽略 */
}

function makeWaveform(track: AudioTrack): AudioWaveform {
  const peaks = new Float32Array(2400);
  const channels = Array.from({ length: track.buffer.numberOfChannels }, (_, i) => track.buffer.getChannelData(i));
  for (let bin = 0; bin < peaks.length; bin++) {
    const from = Math.floor((bin / peaks.length) * track.buffer.length);
    const to = Math.max(from + 1, Math.floor(((bin + 1) / peaks.length) * track.buffer.length));
    let peak = 0;
    for (const channel of channels) for (let i = from; i < Math.min(to, channel.length); i++) peak = Math.max(peak, Math.abs(channel[i]));
    peaks[bin] = peak;
  }
  return { name: track.name, duration: track.buffer.duration, peaks };
}

// ---------- 通用：滚轮步进（鼠标一格 = 一步，触控板累计到阈值才算一步） ----------
function wheelStepper(onStep: (dir: 1 | -1, e: WheelEvent) => void, threshold = 40) {
  let acc = 0;
  return (e: WheelEvent) => {
    e.preventDefault();
    const raw = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    acc += raw * (e.deltaMode === 1 ? 33 : 1);
    if (Math.abs(acc) >= threshold) {
      onStep(acc > 0 ? 1 : -1, e); // 1 = 向下滚
      acc = 0;
    }
  };
}

// ---------- 导入（可撤销） ----------
let statusTimer = 0;
function flashStatus(msg: string) {
  status.textContent = msg;
  window.clearTimeout(statusTimer);
  statusTimer = window.setTimeout(updateStatus, 3500);
}

// 演奏页没有状态栏：导出类操作额外弹一个底部小提示，两种页面都能看到回执
const toastEl = $("toast");
let toastTimer = 0;
function toast(msg: string, ms = 3200) {
  flashStatus(msg);
  toastEl.textContent = msg;
  toastEl.hidden = false;
  requestAnimationFrame(() => toastEl.classList.add("show"));
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.classList.remove("show");
    window.setTimeout(() => (toastEl.hidden = true), 220);
  }, ms);
}

type PickedFileHandle = {
  createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
};
type SaveTarget =
  | { kind: "tauri"; path: string }
  | { kind: "picker"; handle: PickedFileHandle }
  | { kind: "download"; name: string };

const tauriInvoke = () =>
  (window as unknown as { __TAURI__?: { core?: { invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T> } } })
    .__TAURI__?.core?.invoke;

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

const parentDirOf = (p: string) => {
  const idx = Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/"));
  return idx > 0 ? p.slice(0, idx) : "";
};

async function pickSaveTarget(defaultName: string, ext: string, filterLabel: string, mime: string): Promise<SaveTarget | null> {
  const invoke = tauriInvoke();
  if (invoke) {
    let initialDir: string | null = null;
    try {
      initialDir = localStorage.getItem("br.saveDir");
    } catch { /* ignore */ }
    const path = await invoke<string | null>("pick_save_path", {
      defaultName,
      ext,
      filterLabel,
      initialDir,
    });
    if (!path) return null;
    const dir = parentDirOf(path);
    if (dir) {
      try {
        localStorage.setItem("br.saveDir", dir);
      } catch { /* ignore */ }
    }
    return { kind: "tauri", path };
  }
  const picker = (window as unknown as {
    showSaveFilePicker?: (opts: {
      suggestedName?: string;
      types?: { description: string; accept: Record<string, string[]> }[];
    }) => Promise<PickedFileHandle>;
  }).showSaveFilePicker;
  if (typeof picker === "function") {
    try {
      const handle = await picker({
        suggestedName: defaultName,
        types: [{ description: filterLabel, accept: { [mime]: ["." + ext] } }],
      });
      return { kind: "picker", handle };
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") return null;
      return { kind: "download", name: defaultName };
    }
  }
  return { kind: "download", name: defaultName };
}

async function writeSaveTarget(target: SaveTarget, blob: Blob): Promise<void> {
  if (target.kind === "tauri") {
    const invoke = tauriInvoke();
    if (!invoke) throw new Error("Desktop file writer unavailable");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const chunkSize = 3 * 1024 * 1024;
    if (bytes.length === 0) {
      await invoke("write_file_chunk", { path: target.path, dataB64: "", append: false });
      return;
    }
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      const slice = bytes.subarray(offset, offset + chunkSize);
      await invoke("write_file_chunk", {
        path: target.path,
        dataB64: bytesToBase64(slice),
        append: offset > 0,
      });
    }
    return;
  }
  if (target.kind === "picker") {
    const writable = await target.handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return;
  }
  downloadBlob(blob, target.name);
}

async function saveProject() {
  const project: BrpProject = {
    version: 1,
    name: currentProjectName,
    midi: {
      ppq: data.ppq,
      files: data.files.map((f) => ({ ...f })),
      tracks: data.tracks.map((t) => ({ ...t, channels: [...t.channels] })),
      notes: data.notes.map((n) => ({ ...n })),
      tempos: data.tempos.map(({ tick, uspq }) => ({ tick, uspq })),
      timeSigs: data.timeSigs.map((t) => ({ ...t })),
    },
    audio: audioTracks.map((t) => ({ name: t.name, dataUrl: t.dataUrl ?? "" })),
    view: roll.getViewState(),
    shownFiles: data.files.filter((f) => shownFiles.has(f.id)).map((f) => f.name),
    playhead: transport.position,
    timing: { midiDelay: transport.midiDelay, midiDelayBeats: delayBeats },
  };
  if (project.audio.some((t) => !t.dataUrl)) {
    toast("AUDIO TRACK CANNOT BE EMBEDDED");
    return;
  }
  try {
    const target = await pickSaveTarget(`${safeName()}.alp`, "alp", "Aurelia Project", "application/json");
    if (!target) return;
    const blob = new Blob([JSON.stringify(project)], { type: "application/json" });
    await writeSaveTarget(target, blob);
    toast(`PROJECT SAVED · ${fmtBytes(blob.size)}`);
  } catch (err) {
    toast("SAVE FAILED: " + (err as Error).message);
  }
}

const safeName = () => (currentProjectName || "aurelia").replace(/[\\/:*?"<>|]/g, "_");
const fmtBytes = (bytes: number) => bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`;

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** 导出编辑后的 MIDI（tick、速度、拍号、每条轨道的音符与通道都写回） */
async function exportMidi() {
  flushBpm();
  if (!data.notes.length) {
    toast("NOTHING TO EXPORT");
    return;
  }
  try {
    const target = await pickSaveTarget(`${safeName()}.mid`, "mid", "MIDI File", "audio/midi");
    if (!target) return;
    const bytes = encodeMidi(data);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "audio/midi" });
    await writeSaveTarget(target, blob);
    toast(`MIDI SAVED · ${data.notes.length} notes · ${fmtBytes(blob.size)}`);
  } catch (err) {
    toast("SAVE FAILED: " + (err as Error).message);
  }
}

const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));
async function waitUntil(cond: () => boolean, timeout: number): Promise<boolean> {
  const t0 = performance.now();
  while (performance.now() - t0 < timeout) {
    if (cond()) return true;
    await wait(40);
  }
  return false;
}

let recording = false;
let offlineExport = false;
let renderingWav = false;

/**
 * 录制演奏页：开头先留 1.0 秒静帧再起播；播完后等所有动态（音高雷达、五度圈、音符回弹）
 * 归零，再留 0.5 秒才停止。导出 MP4（浏览器不支持 MP4 时退回 WebM）。
 */
async function exportVideo() {
  if (recording) return;
  if (!canRecord()) {
    toast("THIS BROWSER CANNOT RECORD VIDEO");
    return;
  }
  if (!data.notes.length && !audioTracks.length) {
    toast("NOTHING TO RECORD");
    return;
  }
  recording = true;
  flushBpm();
  try {
    const target = await pickSaveTarget(`${safeName()}.mp4`, "mp4", "MP4 Video", "video/mp4");
    if (!target) return;

    if (page !== "perform") setPage("perform");
    transport.pause();
    transport.seek(transport.minPosition);
    roll.playhead = transport.minPosition;
    roll.playing = false;
    roll.invalidate();
    document.body.classList.add("recording");

    // 离线逐帧：每帧固定 1/fps 秒，不依赖实时渲染速度，帧数稳定
    const fps = export60 ? 60 : 30;
    const leader = 1.0;
    const tail = 0.5;
    const start = transport.minPosition;
    const end = Math.max(transport.endTime, start + 0.05);
    const totalFrames = Math.max(2, Math.ceil((leader + (end - start) + tail) * fps));
    const recordState = transport.playbackState;
    const recorder = new StageRecorder({
      roll: $("roll") as HTMLCanvasElement,
      stats: $("stats") as HTMLCanvasElement,
      audio: transport.getRecordStream(),
      leader,
      // 只用来告诉封装器「要建音轨」；真正的 PCM 在 finishManual 里直接传
      renderAudio: recordState.midi || recordState.audio ? async () => null : undefined,
    });
    const manual = await recorder.beginManual(fps, exportHigh ? "high" : "standard");
    if (!manual) {
      toast("VIDEO EXPORT NOT SUPPORTED ON THIS DEVICE");
      return;
    }
    toast("RENDERING…", 600000);
    let buffer: AudioBuffer | null = null;
    if (recordState.midi || recordState.audio) {
      const res = await renderPieceToBuffer({
        data,
        includeMidi: recordState.midi,
        includeAudio: recordState.audio,
        mutedTracks: recordState.mutedTracks,
        audioTracks: recordState.audioTracks,
        delay: transport.midiDelay,
        sampleRate: 48000,
      });
      buffer = res.buffer;
    }
    offlineExport = true;
    const bands = new Uint8Array(1024);
    const showSpectrum = audioTracks.length > 0 && roll.performanceOptions.showSpectrum;
    for (let i = 0; i < totalFrames; i++) {
      const fileT = i / fps;
      const t = Math.max(start, Math.min(end, start + fileT - leader));
      const name = roll.performanceOptions.showChord && fileT >= leader ? chord.update(t)?.name ?? "" : "";
      setChordLabel(name);
      if (buffer) computeSpectrum(buffer, t + transport.midiDelay, bands);
      stats.setSpectrumBands(showSpectrum && buffer ? bands : null, showSpectrum);
      roll.playhead = t;
      roll.audioPlayhead = t;
      roll.playing = true;
      roll.renderNow();
      stats.draw(t, 1e6 + fileT * 1000);
      recorder.encodeStill(Math.round((i * 1e6) / fps), i % (fps * 2) === 0);
      // 编码器有积压时让出主线程等它腾位（用较长的 sleep，界面不会一顿一顿）
      if (recorder.queueSize > 6) {
        while (recorder.queueSize > 6) await wait(8);
      } else {
        await wait(0);
      }
      if (i % fps === 0) toast(`RENDERING… ${Math.round((i / totalFrames) * 100)}%`, 600000);
    }
    offlineExport = false;
    const result = await recorder.finishManual(buffer, leader);
    if (!result) {
      toast("RECORDING FAILED");
      return;
    }
    await writeSaveTarget(target, result.blob);
    toast(`VIDEO SAVED · ${result.ext.toUpperCase()} ${result.width}×${result.height}`);
  } catch (err) {
    toast("RECORDING FAILED: " + (err as Error).message);
  } finally {
    offlineExport = false;
    recording = false;
    document.body.classList.remove("recording");
    transport.releaseRecordStream();
  }
}

/** 离线频谱：对渲染好的 PCM 做 2048 点 FFT，输出与 AnalyserNode 同格式的 0..255 频谱柱 */
const fftN = 2048;
const fftRe = new Float32Array(fftN);
const fftIm = new Float32Array(fftN);
function computeSpectrum(buffer: AudioBuffer, time: number, out: Uint8Array): void {
  const sr = buffer.sampleRate;
  const endIdx = Math.floor(time * sr);
  const left = buffer.getChannelData(0);
  const right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : left;
  for (let i = 0; i < fftN; i++) {
    const idx = endIdx - fftN + i;
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftN - 1));
    const v = idx >= 0 && idx < left.length ? (left[idx] + (idx < right.length ? right[idx] : 0)) * 0.5 : 0;
    fftRe[i] = v * w;
    fftIm[i] = 0;
  }
  for (let i = 1, j = 0; i < fftN; i++) {
    let bit = fftN >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = fftRe[i];
      fftRe[i] = fftRe[j];
      fftRe[j] = tr;
      const ti = fftIm[i];
      fftIm[i] = fftIm[j];
      fftIm[j] = ti;
    }
  }
  for (let len = 2; len <= fftN; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < fftN; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = fftRe[i + k];
        const ui = fftIm[i + k];
        const vr = fftRe[i + k + len / 2] * cr - fftIm[i + k + len / 2] * ci;
        const vi = fftRe[i + k + len / 2] * ci + fftIm[i + k + len / 2] * cr;
        fftRe[i + k] = ur + vr;
        fftIm[i + k] = ui + vi;
        fftRe[i + k + len / 2] = ur - vr;
        fftIm[i + k + len / 2] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  for (let b = 0; b < out.length; b++) {
    const mag = Math.hypot(fftRe[b], fftIm[b]) / (fftN / 2);
    const db = 20 * Math.log10(mag + 1e-9);
    out[b] = Math.max(0, Math.min(255, Math.round(((db + 100) / 70) * 255)));
  }
}

async function exportWav() {
  if (renderingWav) return;
  const state = transport.playbackState;
  if (!state.midi && !state.audio) {
    toast("MIDI AND AUDIO ARE BOTH OFF");
    return;
  }
  renderingWav = true;
  try {
    const target = await pickSaveTarget(`${safeName()}.wav`, "wav", "WAV Audio", "audio/wav");
    if (!target) return;
    toast("RENDERING WAV…", 30000);
    const { blob, seconds } = await renderPieceToWav({
      data,
      includeMidi: state.midi,
      includeAudio: state.audio,
      mutedTracks: state.mutedTracks,
      audioTracks: state.audioTracks,
      delay: transport.midiDelay,
    });
    await writeSaveTarget(target, blob);
    const mb = (blob.size / (1024 * 1024)).toFixed(1);
    toast(`WAV SAVED · ${seconds.toFixed(1)}s · ${mb} MB`);
  } catch (err) {
    toast("WAV FAILED: " + (err as Error).message);
  } finally {
    renderingWav = false;
  }
}

async function loadProject(file: File) {
  const raw = JSON.parse(await file.text()) as Partial<BrpProject>;
  if (raw.version !== 1 || !raw.midi || !Array.isArray(raw.midi.notes) || !Array.isArray(raw.midi.tracks) || !Array.isArray(raw.midi.files)) {
    throw new Error("Unsupported project format");
  }
  const tempos = Array.isArray(raw.midi.tempos) && raw.midi.tempos.length
    ? raw.midi.tempos.map((t) => ({ tick: Number(t.tick), sec: 0, uspq: Number(t.uspq) }))
    : [{ tick: 0, sec: 0, uspq: 500000 }];
  if (!Number.isFinite(raw.midi.ppq) || raw.midi.ppq <= 0 || tempos.some((t) => !Number.isFinite(t.tick) || !(t.uspq > 0))) {
    throw new Error("Invalid tempo or PPQ in project");
  }
  const nextAudio: AudioTrack[] = [];
  for (const item of raw.audio ?? []) {
    if (!item.dataUrl) throw new Error(`Project is missing audio: ${item.name}`);
    nextAudio.push(await transport.decodeAudioDataUrl(item.name, item.dataUrl));
  }
  transport.pause();
  data.ppq = raw.midi.ppq;
  data.files = raw.midi.files.map((f) => ({ id: Number(f.id), name: String(f.name) }));
  data.tracks = raw.midi.tracks.map((t) => ({ ...t, channels: [...t.channels] }));
  data.notes = raw.midi.notes.map((n) => ({ ...n }));
  data.tempos = tempos;
  data.timeSigs = Array.isArray(raw.midi.timeSigs) && raw.midi.timeSigs.length
    ? raw.midi.timeSigs.map((t) => ({ ...t }))
    : [{ tick: 0, num: 4, den: 4 }];
  setTempos(data, tempos.map((t) => t.uspq));
  const maxId = data.files.reduce((max, f) => Math.max(max, f.id), 0);
  reserveFileIdsAfter(maxId);
  audioTracks = nextAudio;
  setSessionTitle(String(raw.name || file.name.replace(/\.(brp|alp)$/i, "")));
  history.clear();
  roll.setData(data);
  mutedAudioTracks.clear();
  roll.setViewState(raw.view ?? {});
  const shown = new Set(raw.shownFiles ?? data.files.map((f) => f.name));
  shownFiles = new Set(data.files.filter((f) => shown.has(f.name)).map((f) => f.id));
  knownFiles = new Set(data.files.map((f) => f.id));
  // 工程里存的 MIDI 延时：秒数与拍数一起恢复，重新导入后与保存时完全一致
  const timing = raw.timing;
  if (timing) {
    const sec = Math.max(0, Number(timing.midiDelay) || 0);
    delayBeats = Math.max(0, Number(timing.midiDelayBeats) || 0);
    delaySecInput.value = String(sec);
    delayBeatInput.value = String(delayBeats);
    transport.setMidiDelay(sec);
  }
  refreshAll();
  roll.setMidiDelay(transport.midiDelay);
  const restored = Number(raw.playhead);
  roll.onSeek(Number.isFinite(restored) && Math.abs(restored) > 0.001 ? restored : transport.minPosition);
}

async function importFiles(files: File[]): Promise<boolean> {
  const midis = files.filter((f) => /\.(mid|midi)$/i.test(f.name));
  const audios = files.filter((f) => /\.(wav|mp3)$/i.test(f.name));
  const projects = files.filter((f) => /\.(brp|alp)$/i.test(f.name));
  if (projects.length) {
    if (files.length !== 1) {
      flashStatus("OPEN A PROJECT FILE BY ITSELF");
      return true;
    }
    try {
      await loadProject(projects[0]);
    } catch (err) {
      flashStatus("PROJECT ERROR: " + (err as Error).message);
    }
    return true;
  }
  const wasEmpty = !data.files.length && !audioTracks.length;
  const hadMidi = data.files.length > 0;
  if (wasEmpty && files.length) setSessionTitle(files[0].name.replace(/\.[^.]+$/, ""));
  const audioErrors: string[] = [];
  const previousAudioTracks = [...audioTracks];
  const importedAudioTracks: AudioTrack[] = [];
  for (const f of audios) {
    try {
      importedAudioTracks.push(await transport.decodeAudioFile(f));
    } catch (err) {
      audioErrors.push(`${f.name}: ${(err as Error).message}`);
    }
  }
  audioTracks.push(...importedAudioTracks);
  const parsed: ParsedFile[] = [];
  const errors: string[] = [];
  for (const f of midis) {
    try {
      parsed.push(parseMidiFile(f.name, new Uint8Array(await f.arrayBuffer())));
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  if (parsed.length) flushBpm();
  const importRecords = parsed.map((p) => appendFile(data, p));
  history.pushImport(
    importRecords,
    importedAudioTracks.length ? previousAudioTracks : undefined,
    importedAudioTracks.length ? [...audioTracks] : undefined,
  ); // 同一批文件（含音频）作为一步撤销
  if ((!hadMidi && parsed.length) || (wasEmpty && audioTracks.length)) {
    roll.onSeek(0);
    roll.fitAll();
  }
  if (errors.length) flashStatus("ERROR: " + errors.join(" | "));
  if (audioErrors.length) flashStatus("AUDIO ERROR: " + audioErrors.join(" | "));
  if (!midis.length && !audios.length && !projects.length) flashStatus("UNSUPPORTED FILE");
  if (importedAudioTracks.length || parsed.length) refreshAll();
  return Boolean(files.length);
}

// ---------- 撤销 / 重做 ----------
roll.onCommit = (changes) => {
  history.push(changes);
  chord.invalidate(); // 音符变了，和弦时间线需要重新分析
  applyFileFilter();
  updateStatus();
};
roll.onSeek = (t, soft) => {
  if (soft) transport.jump(t);
  else transport.seek(t);
  roll.playhead = transport.position;
  roll.invalidate();
};

function undo() {
  withMusicalPosition(() => history.undo(data, audioTracks));
}
function redo() {
  withMusicalPosition(() => history.redo(data, audioTracks));
}
/** 速度变化会改变“秒”，执行前后保持播放线在同一个 tick 上 */
function withMusicalPosition(op: () => boolean) {
  flushBpm();
  const tick = secToTick(data, transport.position);
  const u0 = data.tempos[0].uspq;
  if (!op()) return;
  roll.rescaleTime(data.tempos[0].uspq / u0); // 撤销/重做速度修改时，画面同样保持不动
  const t = tickToSec(data, tick);
  if (Math.abs(t - transport.position) > 1e-9) roll.onSeek(t);
  refreshAll();
}

/** 数据整体可能变了（导入/撤销/重做）后，同步所有界面 */
function refreshAll() {
  reconcileFiles();
  applyFileFilter();
  transport.setAudioTracks(audioTracks, audioTracks.map((track) => mutedAudioTracks.has(track)));
  roll.setAudioWaveforms(audioTracks.map(makeWaveform));
  syncMidiSoundButton();
  roll.afterExternalChange();
  stats.refreshKey();
  stats.setMode(roll.churchModeText());
  chord.invalidate();
  updateStatus();
  renderBpm();
  document.body.classList.toggle("loaded", data.files.length > 0 || audioTracks.length > 0);
}

function updateStatus() {
  if (!data.files.length && !audioTracks.length) {
    status.textContent = "No project";
    return;
  }
  const edited = history.canUndo ? " · Edited" : "";
  status.textContent = `${data.files.length} MIDI · ${audioTracks.length} AUDIO · ${data.tracks.length} TRACKS · ${data.notes.length} NOTES${edited}`;
}

// ---------- BPM：逐位调节 ----------
const BPM_MAX = 500;
const BPM_MIN = 1;
const round3 = (x: number) => Math.round(x * 1000) / 1000;
const curBpm = () => round3(6e7 / data.tempos[0].uspq);
const bpmEl = $("bpm");
const bpmInput = $<HTMLInputElement>("bpm-input");
const bpmArrows = $("bpm-arrows");
// 固定 7 格：百 十 个 . 十分 百分 千分——位置固定，悬停哪格就调节哪一位
const BPM_EXPS = [2, 1, 0, 0, -1, -2, -3];
const bpmCells = BPM_EXPS.map((e, i) => {
  const c = document.createElement("span");
  c.className = "c" + (i === 3 ? " dot" : "");
  c.dataset.e = String(e);
  bpmEl.appendChild(c);
  return c;
});

/** 只显示需要的位数：120 → "120"，120.5 → "120.5"，97.123 → "97.123" */
function renderBpm() {
  bpmEl.classList.toggle("disabled", !data.files.length);
  bpmArrows.classList.toggle("disabled", !data.files.length);
  const t = Math.round(curBpm() * 1000);
  const ip = String(Math.floor(t / 1000));
  const fr = String(t % 1000).padStart(3, "0").replace(/0+$/, "");
  bpmCells[0].textContent = ip.length >= 3 ? ip[ip.length - 3] : "";
  bpmCells[1].textContent = ip.length >= 2 ? ip[ip.length - 2] : "";
  bpmCells[2].textContent = ip[ip.length - 1];
  bpmCells[3].textContent = fr ? "." : "";
  for (let i = 0; i < 3; i++) bpmCells[4 + i].textContent = fr[i] ?? "";
}

// 连续的调节（滚轮、拖动）合并成一步撤销
let bpmGesture: { before: number[]; timer: number } | null = null;

function setBpm(v: number) {
  if (!data.files.length) return;
  const bpm = Math.min(BPM_MAX, Math.max(BPM_MIN, round3(v)));
  if (bpm === curBpm()) return renderBpm();
  if (!bpmGesture) bpmGesture = { before: data.tempos.map((t) => t.uspq), timer: 0 };
  const tick = secToTick(data, transport.position);
  const first = 6e7 / bpm; // 不取整：uspq 保持浮点，才能精确到 0.001 BPM
  const k = first / data.tempos[0].uspq;
  setTempos(data, data.tempos.map((t, i) => (i === 0 ? first : t.uspq * k))); // 有变速时整体按比例缩放
  if (delayBeats) applyMidiDelay("bpm"); // 延时按拍数设置时跟着 BPM 重算
  roll.rescaleTime(k); // 画面不跟着缩放：音符位置不变，只有播放线速度变
  roll.onSeek(tickToSec(data, tick)); // 播放线停在同一拍上
  roll.afterExternalChange();
  renderBpm();
  window.clearTimeout(bpmGesture.timer);
  bpmGesture.timer = window.setTimeout(flushBpm, 700);
}

function flushBpm() {
  const g = bpmGesture;
  if (!g) return;
  window.clearTimeout(g.timer);
  bpmGesture = null;
  const after = data.tempos.map((t) => t.uspq);
  if (after.some((u, i) => u !== g.before[i])) {
    history.pushTempo(g.before, after);
    updateStatus();
  }
}

const cellOf = (e: Event) => (e.target as HTMLElement).closest<HTMLElement>(".c");

// 滚轮：悬停在哪一位，就调节哪一位（向上滚 = 增大）
bpmEl.addEventListener(
  "wheel",
  wheelStepper((dir, e) => {
    const c = cellOf(e);
    if (c) setBpm(curBpm() - dir * 10 ** Number(c.dataset.e));
  }),
  { passive: false },
);

// 按住数字上下拖：从按下的那一位开始调节，每 6px 一步
let bpmDrag: { cell: HTMLElement; y0: number; v0: number; moved: boolean } | null = null;
bpmEl.addEventListener("pointerdown", (e) => {
  const cell = cellOf(e);
  if (e.button !== 0 || !cell || !data.files.length) return;
  bpmEl.setPointerCapture(e.pointerId);
  bpmDrag = { cell, y0: e.clientY, v0: curBpm(), moved: false };
});
bpmEl.addEventListener("pointermove", (e) => {
  const d = bpmDrag;
  if (!d) return;
  if (Math.abs(e.clientY - d.y0) >= 4) d.moved = true;
  if (d.moved) setBpm(d.v0 + Math.round((d.y0 - e.clientY) / 6) * 10 ** Number(d.cell.dataset.e));
});
const endBpmDrag = () => {
  const d = bpmDrag;
  bpmDrag = null;
  if (!d) return;
  if (d.moved) flushBpm();
  else startBpmEdit(); // 单击不拖动 = 键入
};
bpmEl.addEventListener("pointerup", endBpmDrag);
bpmEl.addEventListener("pointercancel", endBpmDrag);

// 上下箭头：只控制个位，点击 ±1，按住连续调节（先停顿一下，再匀速，再加速）
function holdToRepeat(btn: HTMLElement, dir: 1 | -1) {
  let delay = 0;
  let timer = 0;
  let active = false;
  const step = () => setBpm(curBpm() + dir);
  const stop = () => {
    window.clearTimeout(delay);
    window.clearInterval(timer);
    if (active) {
      active = false;
      flushBpm();
    }
  };
  btn.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !data.files.length) return;
    btn.setPointerCapture(e.pointerId);
    active = true;
    step();
    delay = window.setTimeout(() => {
      let n = 0;
      timer = window.setInterval(() => {
        step();
        if (++n === 20) {
          window.clearInterval(timer);
          timer = window.setInterval(step, 35);
        }
      }, 90);
    }, 380);
  });
  btn.addEventListener("pointerup", stop);
  btn.addEventListener("pointercancel", stop);
  btn.addEventListener("lostpointercapture", stop);
}
holdToRepeat($("bpm-up"), 1);
holdToRepeat($("bpm-down"), -1);

// 键入：回车/失焦确认，Esc 取消
let bpmEditing = false;
function startBpmEdit() {
  bpmEditing = true;
  bpmEl.hidden = true;
  bpmInput.hidden = false;
  bpmInput.value = String(curBpm());
  bpmInput.focus();
  bpmInput.select();
}
function endBpmEdit(commit: boolean) {
  if (!bpmEditing) return;
  bpmEditing = false;
  const v = parseFloat(bpmInput.value);
  bpmInput.hidden = true;
  bpmEl.hidden = false;
  if (commit && isFinite(v)) {
    setBpm(v);
    flushBpm();
  }
  renderBpm();
}
bpmInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") endBpmEdit(true);
  else if (e.key === "Escape") endBpmEdit(false);
});
bpmInput.addEventListener("blur", () => endBpmEdit(true));

// ---------- 吸附表格 ----------
const SNAP_MODES = [0, -1, 4, 8, 16, 32]; // 与表格行顺序一致：OFF, BEAT, 1/4 …
const snapBtn = $("btn-snap");
const snapMenu = $("snap-menu");
const snapWrap = $("snap");
const snapLabel = (div: number) => (div === 0 ? "OFF" : div < 0 ? "BEAT" : "1/" + div);

function setSnap(div: number) {
  roll.snapDiv = div;
  snapBtn.textContent = `SNAP ${snapLabel(div)} ▾`;
  snapBtn.classList.toggle("off", div === 0);
  snapMenu.querySelectorAll<HTMLElement>("tr").forEach((tr) => tr.classList.toggle("on", Number(tr.dataset.div) === div));
  try {
    localStorage.setItem("br.snap", String(div));
  } catch {
    /* 隐私模式下可能不可用，忽略 */
  }
  roll.invalidate();
}
snapBtn.addEventListener("click", () => (snapMenu.hidden = !snapMenu.hidden));
snapMenu.querySelectorAll<HTMLElement>("tr").forEach((tr) =>
  tr.addEventListener("click", () => {
    setSnap(Number(tr.dataset.div));
    snapMenu.hidden = true; // 选择后自动收起
  }),
);
// 鼠标在吸附窗口（按钮或展开的表格）上滚轮：快速切换，到头回到另一端
snapWrap.addEventListener(
  "wheel",
  wheelStepper((dir) => {
    const i = SNAP_MODES.indexOf(roll.snapDiv);
    setSnap(SNAP_MODES[(i + dir + SNAP_MODES.length) % SNAP_MODES.length]);
  }),
  { passive: false },
);
let savedSnap = 16;
try {
  const v = Number(localStorage.getItem("br.snap") ?? "16");
  if (SNAP_MODES.includes(v)) savedSnap = v;
} catch {
  /* ignore */
}
setSnap(savedSnap);

// ---------- MIDI 显示选择窗栏 ----------
const filesBtn = $("btn-files");
const filesMenu = $("files-menu");
const filesWrap = $("files");
const filesBody = filesMenu.querySelector("tbody")!;
let shownFiles = new Set<number>(); // 钢琴卷帘里显示的 MIDI
let knownFiles = new Set<number>();
let hiddenTracks: boolean[] | null = null;

function syncTransportFilter() {
  transport.setMutedTracks(page === "edit" ? hiddenTracks : null);
}

/** 新导入的文件自动加入显示；被撤销掉的文件移出；一个都没选时回到全部 */
function reconcileFiles() {
  const ids = data.files.map((f) => f.id);
  const alive = new Set(ids);
  for (const id of ids) if (!knownFiles.has(id)) shownFiles.add(id);
  for (const id of [...shownFiles]) if (!alive.has(id)) shownFiles.delete(id);
  if (!shownFiles.size) ids.forEach((id) => shownFiles.add(id));
  knownFiles = alive;
}

function applyFileFilter() {
  const all = shownFiles.size === data.files.length;
  hiddenTracks = all ? null : data.tracks.map((t) => t.fileId >= 0 && !shownFiles.has(t.fileId));
  roll.setHiddenTracks(hiddenTracks);
  syncTransportFilter();

  // 按钮：全部 → ALL；否则列出所选文件名
  const names = data.files.filter((f) => shownFiles.has(f.id)).map((f) => f.name);
  filesBtn.textContent = (all || !names.length ? "ALL" : names.join(" + ")) + " ▾";

  // 表格
  const rows: string[] = [`<tr class="all${all ? " on" : ""}" data-id="all"><td class="chk"><i></i></td><td class="nm">ALL</td></tr>`];
  for (const f of data.files) {
    rows.push(`<tr class="${shownFiles.has(f.id) ? "on" : ""}" data-id="${f.id}"><td class="chk"><i></i></td><td class="nm"></td><td class="rm" title="Remove this MIDI (undoable)">×</td></tr>`);
  }
  filesBody.innerHTML = rows.join("");
  const nameCells = filesBody.querySelectorAll<HTMLElement>("tr:not(.all) .nm");
  data.files.forEach((f, i) => (nameCells[i].textContent = f.name)); // textContent：文件名里的特殊字符不会被当 HTML

  // 图例：只列出当前显示的文件里的轨道
  const midiLegends = data.tracks.flatMap((t, i) => {
      if (t.fileId >= 0 && !shownFiles.has(t.fileId)) return [];
      const s = document.createElement("span");
      const sw = document.createElement("em");
      const fileIdx = Math.max(0, data.files.findIndex((f) => f.id === t.fileId));
      sw.style.background = trackColorCss(i, fileIdx);
      s.append(sw, t.name);
      return [s];
    });
  const audioLegends = audioTracks.map((track) => {
    const muted = mutedAudioTracks.has(track);
    const chip = document.createElement("span");
    chip.className = "audio-track-chip";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "audio-track-toggle";
    toggle.textContent = track.name;
    toggle.title = muted ? "Unmute this recording" : "Mute this recording";
    toggle.setAttribute("aria-pressed", String(!muted));
    toggle.classList.toggle("muted", muted);
    toggle.addEventListener("click", () => {
      if (mutedAudioTracks.has(track)) mutedAudioTracks.delete(track);
      else mutedAudioTracks.add(track);
      syncTransportAudio();
      applyFileFilter();
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "audio-track-remove";
    remove.textContent = "×";
    remove.title = "Remove this recording (undoable)";
    remove.addEventListener("click", () => removeAudioTrack(track));
    chip.append(toggle, remove);
    return chip;
  });
  trackBox.replaceChildren(...midiLegends, ...audioLegends);
}

function syncTransportAudio() {
  transport.setAudioTracks(audioTracks, audioTracks.map((track) => mutedAudioTracks.has(track)));
  syncMidiSoundButton();
}

/** 删除一个已导入的 MIDI（连同它的轨道和音符），可撤销/重做 */
function removeMidiFile(fileId: number) {
  withMusicalPosition(() => {
    const r = removeFile(data, fileId);
    if (!r) return false;
    history.pushMidiState(r.before, r.after);
    return true;
  });
}

function removeAudioTrack(track: AudioTrack) {
  const index = audioTracks.indexOf(track);
  if (index < 0) return;
  const before = [...audioTracks];
  audioTracks.splice(index, 1);
  history.pushAudioState(before, [...audioTracks]);
  refreshAll();
}

function syncMidiSoundButton() {
  const enabled = transport.midiSoundEnabled;
  midiSoundBtn.textContent = enabled ? "MIDI ON" : "MIDI OFF";
  midiSoundBtn.classList.toggle("on", enabled);
  midiSoundBtn.setAttribute("aria-pressed", String(enabled));
  midiSoundBtn.title = enabled ? "Turn off the built-in MIDI voice" : "Turn on the built-in MIDI voice";
  const audioOn = transport.audioSoundEnabled;
  audioSoundBtn.textContent = audioOn ? "AUDIO ON" : "AUDIO OFF";
  audioSoundBtn.classList.toggle("on", audioOn);
  audioSoundBtn.setAttribute("aria-pressed", String(audioOn));
  audioSoundBtn.title = audioOn ? "Turn off audio tracks" : "Turn on audio tracks";
}

// 鼠标在窗栏上滚轮：依次切换 ALL → 文件1 → 文件2 …（单选），到头循环
filesWrap.addEventListener(
  "wheel",
  wheelStepper((dir) => {
    const n = data.files.length;
    if (!n) return;
    let i = 0; // 0 = ALL，k = 第 k 个文件
    if (shownFiles.size === 1) i = data.files.findIndex((f) => shownFiles.has(f.id)) + 1;
    i = (i + dir + n + 1) % (n + 1);
    shownFiles = i === 0 ? new Set(data.files.map((f) => f.id)) : new Set([data.files[i - 1].id]);
    applyFileFilter();
  }),
  { passive: false },
);

// 点击表格行 = 多选；窗栏保持打开，点窗栏外面才收起
filesBody.addEventListener("click", (e) => {
  const tr = (e.target as HTMLElement).closest<HTMLElement>("tr");
  if (!tr) return;
  if ((e.target as HTMLElement).closest(".rm")) {
    removeMidiFile(Number(tr.dataset.id));
    return;
  }
  const everyone = shownFiles.size === data.files.length;
  if (tr.dataset.id === "all") {
    shownFiles = new Set(data.files.map((f) => f.id));
  } else {
    const id = Number(tr.dataset.id);
    if (everyone) shownFiles = new Set([id]); // 从“全部”点某个 = 只看这个
    else if (shownFiles.has(id)) shownFiles.delete(id);
    else shownFiles.add(id);
    if (!shownFiles.size) shownFiles = new Set(data.files.map((f) => f.id));
  }
  applyFileFilter();
});
filesBtn.addEventListener("click", () => (filesMenu.hidden = !filesMenu.hidden));

// 点击窗栏之外：收起两个下拉
document.addEventListener(
  "pointerdown",
  (e) => {
    const t = e.target as Node;
    if (!snapWrap.contains(t)) snapMenu.hidden = true;
    if (!filesWrap.contains(t)) filesMenu.hidden = true;
    if (!saveWrap.contains(t)) closeSaveMenu();
  },
  true,
);

// ---------- 页面 / 界面 ----------
function setPage(p: Mode) {
  page = p;
  document.body.dataset.page = p;
  roll.setMode(p);
  syncTransportFilter();
  syncChordPlacement();
  document.querySelectorAll<HTMLButtonElement>("#nav button").forEach((b) => b.classList.toggle("on", b.dataset.page === p));
}
document.querySelectorAll<HTMLButtonElement>("#nav button").forEach((b) => b.addEventListener("click", () => setPage(b.dataset.page as Mode)));

const perfSettings = $("perform-settings");
const perfSettingsButton = $<HTMLButtonElement>("btn-perform-settings");
const perfPanel = $("perform-panel");

/** 统计面板不可见时（P 键或窄窗口），和弦名改画在卷帘画布左下角 */
function syncChordPlacement() {
  const inline = document.body.classList.contains("no-stats") || window.innerWidth <= 960;
  roll.setInlineChord(inline);
}
window.addEventListener("resize", syncChordPlacement);
const perfFields = {
  showMidi: $<HTMLInputElement>("perf-midi"), showAudio: $<HTMLInputElement>("perf-audio"),
  showMidiProgress: $<HTMLInputElement>("perf-midi-progress"),
  showPlayhead: $<HTMLInputElement>("perf-playhead"),
  showChurchMode: $<HTMLInputElement>("perf-mode"), showChord: $<HTMLInputElement>("perf-chord"),
  showFifths: $<HTMLInputElement>("perf-fifths"),
  showRadar: $<HTMLInputElement>("perf-radar"), showSpectrum: $<HTMLInputElement>("perf-spectrum"), continuousLinear: $<HTMLInputElement>("perf-linear"),
  snapProgress: $<HTMLInputElement>("perf-snap-progress"),
  displayBars: $<HTMLInputElement>("perf-bars"),
};
// 导出设置：60/30 帧、是否原画质量
let export60 = true;
let exportHigh = true;
try {
  const raw = JSON.parse(localStorage.getItem("br.export") ?? "null") as { fps?: number; quality?: string } | null;
  if (raw) {
    export60 = raw.fps !== 30;
    exportHigh = raw.quality !== "standard";
  }
} catch { /* 默认值 */ }
const export60Input = $<HTMLInputElement>("perf-export-60");
const exportHighInput = $<HTMLInputElement>("perf-export-hq");
export60Input.checked = export60;
exportHighInput.checked = exportHigh;
function saveExportSettings() {
  export60 = export60Input.checked;
  exportHigh = exportHighInput.checked;
  try {
    localStorage.setItem("br.export", JSON.stringify({ fps: export60 ? 60 : 30, quality: exportHigh ? "original" : "standard" }));
  } catch { /* 忽略 */ }
}
export60Input.addEventListener("input", saveExportSettings);
exportHighInput.addEventListener("input", saveExportSettings);

for (const key of ["showMidi", "showMidiProgress", "showAudio", "showPlayhead", "showChurchMode", "showChord", "showFifths", "showRadar", "showSpectrum", "continuousLinear", "snapProgress"] as const) {
  perfFields[key].checked = roll.performanceOptions[key];
}
perfFields.displayBars.value = String(roll.performanceOptions.displayBars);
function savePerformanceSettings() {
  // 不传 playheadRatio：播放线位置由鼠标拖动/模式切换在 roll 内维护
  const options: Partial<PerformanceOptions> & Pick<PerformanceOptions, "showFifths" | "showRadar" | "showChord"> = {
    showMidi: perfFields.showMidi.checked, showMidiProgress: perfFields.showMidiProgress.checked,
    showAudio: perfFields.showAudio.checked,
    showPlayhead: perfFields.showPlayhead.checked,
    showChurchMode: perfFields.showChurchMode.checked, showChord: perfFields.showChord.checked,
    showFifths: perfFields.showFifths.checked,
    showRadar: perfFields.showRadar.checked, showSpectrum: perfFields.showSpectrum.checked, continuousLinear: perfFields.continuousLinear.checked,
    snapProgress: perfFields.snapProgress.checked,
    displayBars: Number(perfFields.displayBars.value) || 4,
  };
  roll.setPerformanceOptions(options);
  stats.setOptions(options.showFifths, options.showRadar);
  stats.setChordEnabled(options.showChord);
  stats.setMode(roll.churchModeText());
  document.body.classList.toggle("no-stats", !options.showFifths && !options.showRadar);
  syncChordPlacement();
  if (!options.showChord) setChordLabel("");
  try { localStorage.setItem("br.performance", JSON.stringify({ ...roll.performanceOptions })); } catch { /* current session remains configured */ }
}
for (const field of Object.values(perfFields)) field.addEventListener("input", savePerformanceSettings);

// MIDI 延时：秒数和 1/4 拍数二选一，改一个就把另一个归零；拍数模式跟着 BPM 换算
const delaySecInput = $<HTMLInputElement>("perf-delay-sec");
const delayBeatInput = $<HTMLInputElement>("perf-delay-beat");
let delayBeats = 0;
const bpmNow = () => 6e7 / (data.tempos[0]?.uspq ?? 500000);
function applyMidiDelay(from: "sec" | "beat" | "bpm") {
  let seconds = 0;
  if (from === "beat") {
    delayBeats = Math.max(0, Math.min(64, delayBeatInput.valueAsNumber || 0));
    delaySecInput.value = "0";
    seconds = delayBeats * (60 / bpmNow());
  } else if (from === "sec") {
    const sec = Math.max(0, Math.min(120, delaySecInput.valueAsNumber || 0));
    delayBeatInput.value = "0";
    delayBeats = 0;
    delaySecInput.value = sec ? sec.toFixed(2).replace(/0+$/, "").replace(/\.$/, "") : "0";
    seconds = sec;
  } else {
    // BPM 变化：拍数模式要重新折算成秒
    seconds = delayBeats * (60 / bpmNow());
    if (delayBeats) delaySecInput.value = seconds.toFixed(2);
  }
  transport.setMidiDelay(seconds);
  roll.setMidiDelay(seconds);
  // 用户改延时数字时把播放线送回音频最前（-delay），立刻能试听前奏；
  // BPM 变化引起的重算不动播放线（setBpm 自己会保持同一拍）
  if (from !== "bpm") headerSeekToAudioFront();
}

/** 播放线回到音频最前：位置 = -延时 */
function headerSeekToAudioFront() {
  if (transport.playing) transport.pause();
  roll.onSeek(transport.minPosition);
}
delaySecInput.addEventListener("change", () => applyMidiDelay("sec"));
delayBeatInput.addEventListener("change", () => applyMidiDelay("beat"));
// 演奏页设置里的三个数字框（每页小节数 / 延时秒 / 延时拍）同样换成细小双三角
attachStepper(perfFields.displayBars, 1);
attachStepper(delaySecInput, 0.1, 2);
attachStepper(delayBeatInput, 0.25, 2);
perfSettingsButton.addEventListener("click", () => {
  perfPanel.hidden = !perfPanel.hidden;
  perfSettingsButton.setAttribute("aria-expanded", String(!perfPanel.hidden));
});
roll.onPerformanceOptionsChange = (options) => {
  savePerformanceSettings();
};
document.addEventListener("pointerdown", (e) => {
  if (!perfSettings.contains(e.target as Node)) {
    perfPanel.hidden = true;
    perfSettingsButton.setAttribute("aria-expanded", "false");
  }
}, true);

const setClean = (on: boolean) => {
  document.body.classList.toggle("clean", on);
  roll.setClean(on);
};
const toggleClean = () => setClean(!document.body.classList.contains("clean"));

$("btn-open").addEventListener("click", () => fileInput.click());
// SAVE：先选导出格式（MIDI / MP4 / WAV / 工程文件），MP4 下展开画质开关
const saveBtn = $<HTMLButtonElement>("btn-save");
const saveMenu = $("save-menu");
const saveWrap = $("save");
const saveMp4Row = saveMenu.querySelector<HTMLElement>('tr[data-act="mp4-toggle"]')!;
const saveMp4Sub = $("save-mp4-sub");
function closeSaveMenu() {
  saveMenu.hidden = true;
  saveBtn.setAttribute("aria-expanded", "false");
  saveMp4Sub.hidden = true;
  saveMp4Row.classList.remove("open");
  saveMp4Row.setAttribute("aria-expanded", "false");
}
saveBtn.addEventListener("click", () => {
  if (saveMenu.hidden) {
    saveMenu.hidden = false;
    saveBtn.setAttribute("aria-expanded", "true");
  } else {
    closeSaveMenu();
  }
});
saveMenu.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  if (target.closest("#btn-export-mp4")) {
    closeSaveMenu();
    void exportVideo();
    return;
  }
  if (target.closest("#save-mp4-sub")) return;
  const tr = target.closest<HTMLElement>("tr");
  if (!tr) return;
  if (tr.dataset.act === "mp4-toggle") {
    const open = saveMp4Sub.hidden;
    saveMp4Sub.hidden = !open;
    saveMp4Row.classList.toggle("open", open);
    saveMp4Row.setAttribute("aria-expanded", String(open));
    return;
  }
  closeSaveMenu();
  if (tr.dataset.act === "midi") void exportMidi();
  else if (tr.dataset.act === "wav") void exportWav();
  else if (tr.dataset.act === "brp") void saveProject();
});
$("btn-new-project").addEventListener("click", dismissStartup);
$("btn-open-project").addEventListener("click", () => {
  dismissStartup();
  fileInput.click();
});
fileInput.addEventListener("change", async () => {
  const files = [...(fileInput.files ?? [])];
  const opened = await importFiles(files);
  if (files.length && opened) dismissStartup();
  fileInput.value = "";
});
$("btn-fit").addEventListener("click", () => roll.fit());
$("btn-hide").addEventListener("click", toggleClean);
function togglePlay() {
  if (!transport.playing) {
    // 先复位并对齐，再起播：播完后重播不会在起播后又跳转一次
    if (transport.rewindIfEnded()) roll.playhead = transport.position;
    roll.alignBeforePlay();
  } else {
    // 暂停立刻清掉和弦，否则统计画面停在最后一帧会继续显示
    setChordLabel("");
    stats.draw(transport.position, performance.now());
  }
  transport.toggle();
}
playBtn.addEventListener("click", togglePlay);
function resetPlayback() {
  const start = transport.minPosition;
  if (transport.position <= start + 0.015) {
    transport.hardStop();
    roll.playhead = start;
    roll.playing = false;
    roll.invalidate();
    return;
  }
  if (transport.playing) transport.pause();
  transport.seek(start);
  roll.playhead = start;
  roll.playing = false;
  roll.invalidate();
}
resetBtn.addEventListener("click", resetPlayback);
midiSoundBtn.addEventListener("click", () => {
  transport.setMidiSoundEnabled(!transport.midiSoundEnabled);
  syncMidiSoundButton();
});
audioSoundBtn.addEventListener("click", () => {
  transport.setAudioSoundEnabled(!transport.audioSoundEnabled);
  syncMidiSoundButton();
});

// ---------- 内置音色：只有 Salamander 采样钢琴，启动即预载 ----------
void transport.ensurePiano().then((ok) => {
  if (ok) flashStatus("PIANO READY · SALAMANDER");
  else flashStatus("PIANO SAMPLES UNAVAILABLE");
});

// ---------- 试听：左侧琴键 / 新增音符 ----------
roll.onPreview = (pitch, velocity) => transport.preview(pitch, velocity);
roll.onPreviewStop = () => transport.stopPreview();
roll.onAudition = (pitch, velocity) => transport.audition(pitch, velocity);

// 按钮不抢键盘焦点，否则空格会再触发一次按钮点击
document.querySelectorAll("button").forEach((b) => b.addEventListener("mousedown", (e) => e.preventDefault()));

// ---------- 快捷键 ----------
window.addEventListener("keydown", (e) => {
  if (!document.body.classList.contains("started") && !document.body.classList.contains("loaded")) return;
  if (e.target instanceof HTMLInputElement) return; // 在输入框里打字时不触发全局快捷键
  const k = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (mod && k === "q") {
    e.preventDefault();
    if (page === "edit") roll.quantizeSelected();
  } else if (mod && k === "c") {
    if (page === "edit") {
      e.preventDefault();
      roll.copySelected();
    }
  } else if (mod && k === "x") {
    if (page === "edit") {
      e.preventDefault();
      roll.cutSelected();
    }
  } else if (mod && k === "v") {
    if (page === "edit") {
      e.preventDefault();
      roll.pasteAtPlayhead();
    }
  } else if (mod && k === "z") {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  } else if (mod && k === "y") {
    e.preventDefault();
    redo();
  } else if (mod && k === "b") {
    e.preventDefault();
    if (page === "edit") roll.duplicateSelected(); // 复制所选音符，接在选择的最末尾
  } else if (mod && k === "a") {
    e.preventDefault();
    if (page === "edit") roll.selectAll();
  } else if (k === " ") {
    e.preventDefault();
    togglePlay();
  } else if (mod || e.altKey) {
    return;
  } else if (k === "h") toggleClean();
  else if (k === "escape") {
    if (!snapMenu.hidden || !filesMenu.hidden || !saveMenu.hidden) {
      snapMenu.hidden = true;
      filesMenu.hidden = true;
      closeSaveMenu();
    } else if (document.body.classList.contains("clean")) setClean(false);
    else roll.clearSelection();
  } else if ((k === "delete" || k === "backspace") && page === "edit") roll.deleteSelected();
  else if (k === "p" && page === "perform") {
    document.body.classList.toggle("no-stats");
    syncChordPlacement();
  }
  else if (k === "home") roll.onSeek(0);
  else if (k === "f" && page === "edit") roll.fit();
});

// ---------- 拖拽导入（tauri.conf 已关闭原生拖放拦截，直接用 HTML5 事件）----------
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  e.preventDefault();
  dragDepth++;
  document.body.classList.add("dragging");
});
window.addEventListener("dragleave", () => {
  if (--dragDepth <= 0) document.body.classList.remove("dragging");
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  const files = [...(e.dataTransfer?.files ?? [])];
  if (files.length) dismissStartup();
  importFiles(files);
});

// ---------- 每帧：播放线、时间、按钮状态 ----------
// 位置可能为负（MIDI 延时播放时从 -delay 起，代表音频前奏），负号单独处理
const fmt = (s: number) => {
  const sign = s < -0.05 ? "-" : "";
  const v = Math.abs(s);
  return `${sign}${Math.floor(v / 60)}:${(v % 60).toFixed(1).padStart(4, "0")}`;
};
const noteInspector = $("note-inspector");
const noteFields = {
  pitch: $<HTMLInputElement>("note-pitch"),
  start: $<HTMLInputElement>("note-start"),
  dur: $<HTMLInputElement>("note-dur"),
  vel: $<HTMLInputElement>("note-vel"),
};
let noteInspectorKey = "";
function updateNoteInspector() {
  const note = page === "edit" && roll.selection.size === 1 ? roll.selection.values().next().value as Note : null;
  noteInspector.hidden = !note;
  if (!note) {
    noteInspectorKey = "";
    return;
  }
  if (noteInspector.contains(document.activeElement)) return;
  const key = `${note.track}:${note.pitch}:${note.startTick}:${note.durTick}:${note.vel}`;
  if (key === noteInspectorKey) return;
  noteInspectorKey = key;
  noteFields.pitch.value = String(note.pitch);
  noteFields.start.value = note.start.toFixed(3);
  noteFields.dur.value = note.dur.toFixed(3);
  noteFields.vel.value = String(note.vel);
}
for (const field of ["pitch", "start", "dur", "vel"] as const) {
  noteFields[field].addEventListener("change", () => {
    roll.editSelectedNote(field, noteFields[field].valueAsNumber);
    noteInspectorKey = "";
  });
  noteFields[field].addEventListener("blur", updateNoteInspector);
}
/** 给数字输入加一对 BPM 同款细小双三角（替掉浏览器原生箭头）；step / decimals 决定步进与格式 */
function attachStepper(input: HTMLInputElement, step = 1, decimals = 0) {
  const wrap = document.createElement("span");
  wrap.className = "stepper";
  input.parentNode?.insertBefore(wrap, input);
  wrap.appendChild(input);
  const arrows = document.createElement("span");
  arrows.className = "step-arrows";
  for (const dir of [1, -1]) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.tabIndex = -1;
    btn.textContent = dir > 0 ? "▴" : "▾";
    btn.addEventListener("click", () => {
      const min = input.min === "" ? -Infinity : Number(input.min);
      const max = input.max === "" ? Infinity : Number(input.max);
      const next = Math.min(max, Math.max(min, (input.valueAsNumber || 0) + dir * step));
      input.value = decimals ? next.toFixed(decimals) : String(Math.round(next));
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    arrows.appendChild(btn);
  }
  wrap.appendChild(arrows);
}

// 选中音符的参数格
attachStepper(noteFields.pitch, 1);
attachStepper(noteFields.start, 0.01, 3);
attachStepper(noteFields.dur, 0.01, 3);
attachStepper(noteFields.vel, 1);
let lastPos = -1;
let lastPlaying = false;
let lastText = "";

// ---------- 主题：羊皮纸 / 暗色 ----------
const themeBtn = $<HTMLButtonElement>("btn-theme");
function applyTheme(mode: ThemeMode, persist = true) {
  setTheme(mode);
  installPaperBackground();
  themeBtn.textContent = mode === "dark" ? "LIGHT" : "DARK";
  themeBtn.title = mode === "dark" ? "Back to the parchment theme" : "Switch to the dark theme";
  roll.refreshTheme();
  stats.refresh();
  if (persist) {
    try { localStorage.setItem("br.theme", mode); } catch { /* 忽略 */ }
  }
}
let savedTheme: ThemeMode = "light";
try {
  savedTheme = localStorage.getItem("br.theme") === "dark" ? "dark" : "light";
} catch { /* 忽略 */ }
applyTheme(savedTheme, false);
themeBtn.addEventListener("click", () => applyTheme(themeMode() === "dark" ? "light" : "dark"));
installPaperBackground();

(function frame() {
  if (offlineExport) {
    requestAnimationFrame(frame);
    return;
  }
  let pos = transport.position;
  const duration = transport.endTime;
  if (transport.playing && pos >= duration) {
    transport.pause();
    transport.seek(duration); // 播放线精确停在终点
    pos = duration;
    // 播完立刻抹掉和弦（统计画面随后不再刷新，否则会一直停在最后一帧）
    setChordLabel("");
  }
  if (pos !== lastPos || transport.playing !== lastPlaying) {
    // 不再钳在 MIDI 终点：音频比 MIDI 长时，播放线要跟着音频继续走
    roll.playhead = pos;
    roll.audioPlayhead = pos;
    roll.playing = transport.playing;
    roll.invalidate();
    lastPos = pos;
    lastPlaying = transport.playing;
  }
  updateNoteInspector();
  if ((page as Mode) === "perform") {
    const now = performance.now();
    // 有音频轨才显示频谱（没有音频时这块整块不占位）
    stats.setSpectrum(audioTracks.length ? transport.getAnalyser() : null, audioTracks.length > 0 && roll.performanceOptions.showSpectrum);
    stats.draw(pos, now);
    // 只有真正在播放 MIDI 时才显示和弦名（暂停/停止时留白）
    const chordName = transport.playing && roll.performanceOptions.showChord ? chord.update(pos)?.name ?? "" : "";
    setChordLabel(chordName);
  }
  const text = `${fmt(Math.min(pos, duration))} / ${fmt(duration)}`;
  if (text !== lastText) {
    timeEl.textContent = text;
    lastText = text;
  }
  playBtn.textContent = transport.playing ? "❚❚" : "▶";
  requestAnimationFrame(frame);
})();

renderBpm();
refreshAll();

/** 从命令行参数打开工程（资源管理器里双击 .alp / .brp） */
async function openStartupProject() {
  const invoke = tauriInvoke();
  if (!invoke) return;
  try {
    const path = await invoke<string | null>("initial_file");
    if (!path || !/\.(alp|brp)$/i.test(path)) return;
    const text = await invoke<string>("read_text_file", { path });
    const name = path.split(/[\\/]/).pop() || "project.alp";
    const file = new File([text], name, { type: "application/json" });
    await loadProject(file);
    dismissStartup();
  } catch (err) {
    toast("PROJECT ERROR: " + (err as Error).message);
  }
}
void openStartupProject();

// 字体就绪后重绘：canvas 不会自动使用随后加载的 webfont，必须显式 load 一次
const FONT_SPECS = [
  '300 30px "Cormorant Garamond"', '400 30px "Cormorant Garamond"',
  '500 30px "Cormorant Garamond"', '600 30px "Cormorant Garamond"',
  '300 12px "Spectral"', '400 12px "Spectral"', '500 12px "Spectral"',
];
Promise.all(FONT_SPECS.map((spec) => document.fonts.load(spec)))
  .then(() => {
    roll.invalidate();
    stats.refresh();
  })
  .catch(() => {
    /* 字体不可用时退回系统衬线，界面仍可用 */
  });

// 仅调试用：?debug 时暴露内部对象，便于自动化测试
if (location.search.includes("debug")) Object.assign(window, { __br: { roll, history, transport, data, shown: () => [...shownFiles] } });