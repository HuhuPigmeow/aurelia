// 离线渲染整曲为 WAV：按当前开关导出「用户实际听到的声音」——
// MIDI ON 才渲染钢琴与打击乐，AUDIO ON 才混入导入的音频轨，两个都开就是整曲混音。
// 用 OfflineAudioContext 一次性排好全部音符再离线渲染，比实时录音快且没有掉帧问题。

import { makeNoise, makePianoWave, playNote } from "./audio.ts";
import { PianoSamples } from "./sampler.ts";
import type { MidiData } from "./midi.ts";

export interface WavRenderOptions {
  data: MidiData;
  includeMidi: boolean;
  includeAudio: boolean;
  /** 每个全局轨道的静音标记（null = 全都不静音） */
  mutedTracks: boolean[] | null;
  audioTracks: { buffer: AudioBuffer; muted: boolean }[];
  /** MIDI 整体延后秒数（音频不动） */
  delay?: number;
  sampleRate?: number;
}

/** 16bit PCM WAV 编码 */
export function encodeWav(buffer: AudioBuffer): Blob {
  const channels = Math.min(2, buffer.numberOfChannels);
  const frames = buffer.length;
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const dataSize = frames * blockAlign;
  const view = new DataView(new ArrayBuffer(44 + dataSize));
  const writeStr = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channels, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  const chans: Float32Array[] = [];
  for (let c = 0; c < channels; c++) chans.push(buffer.getChannelData(c));
  let offset = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const s = Math.max(-1, Math.min(1, chans[c][i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
  }
  return new Blob([view.buffer], { type: "audio/wav" });
}

async function renderPieceBuffer(options: WavRenderOptions): Promise<{ buffer: AudioBuffer; seconds: number }> {
  const data = options.data;
  const delay = Math.max(0, options.delay ?? 0);
  const sampleRate = options.sampleRate ?? 44100;
  const audioSeconds = Math.max(0, ...options.audioTracks.filter((t) => !t.muted).map((t) => t.buffer.duration));
  const midiSeconds = options.includeMidi ? Math.max(data.endSec, 0) + delay : 0;
  // 尾巴：钢琴长音自然衰减约 5~7 秒，留 3 秒足够听完整
  let seconds = Math.max(audioSeconds, midiSeconds) + 3;
  if (!Number.isFinite(seconds) || seconds < 1) seconds = 1;

  const ctx = new OfflineAudioContext(2, Math.ceil(seconds * sampleRate), sampleRate);
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -12;
  comp.knee.value = 24;
  comp.ratio.value = 4;
  comp.attack.value = 0.006;
  comp.release.value = 0.25;
  const out = ctx.createGain();
  out.gain.value = 0.8;
  out.connect(comp).connect(ctx.destination);
  const bus = ctx.createGain();
  bus.connect(out);

  if (options.includeAudio) {
    for (const track of options.audioTracks) {
      if (track.muted) continue;
      const src = ctx.createBufferSource();
      src.buffer = track.buffer;
      src.connect(bus);
      src.start(0);
    }
  }

  if (options.includeMidi && data.notes.length) {
    let piano: PianoSamples | null = new PianoSamples(ctx);
    try {
      const ok = await piano.load();
      if (!ok) piano = null;
    } catch {
      piano = null;
    }
    const res = piano ? null : { noise: makeNoise(ctx), wave: makePianoWave(ctx) };
    for (const n of data.notes) {
      if (options.mutedTracks?.[n.track]) continue;
      const at = n.start + delay;
      if (at >= seconds) continue;
      if (n.channel === 9) {
        playNote(ctx, bus, res ?? { noise: makeNoise(ctx), wave: makePianoWave(ctx) }, n, at);
      } else if (piano?.ready) {
        piano.play(bus, n.pitch, n.vel / 127, at, at + Math.max(n.dur, 0.05));
      } else if (res) {
        // 采样不可用时退回内置合成音色，保证导出的不是一段静音
        playNote(ctx, bus, res, n, at);
      }
    }
  }

  const rendered = await ctx.startRendering();
  return { buffer: rendered, seconds };
}

export async function renderPieceToBuffer(options: WavRenderOptions): Promise<{ buffer: AudioBuffer; seconds: number }> {
  return renderPieceBuffer(options);
}

export async function renderPieceToWav(options: WavRenderOptions): Promise<{ blob: Blob; seconds: number }> {
  const { buffer, seconds } = await renderPieceBuffer(options);
  return { blob: encodeWav(buffer), seconds };
}
