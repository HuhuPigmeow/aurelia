// 零依赖 Standard MIDI File 编码器：把当前工程（已编辑的 tick 数据）写回 .mid。
// 输出 format 1：轨道 0 只放速度/拍号，之后每条工程轨道一条 MTrk，通道沿用音符自己的通道。

import type { MidiData } from "./midi.ts";

const str = (s: string) => [...s].map((c) => c.charCodeAt(0) & 0xff);

/** 可变长度量（VLQ）：每字节 7 位，最高位表示还有后继 */
export function vlq(value: number): number[] {
  let v = Math.max(0, Math.round(value));
  const out = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    out.unshift((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return out;
}

const u32 = (v: number) => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
const u16 = (v: number) => [(v >>> 8) & 0xff, v & 0xff];

interface Event {
  tick: number;
  /** 同一 tick 上的排序：0 = 元事件/收尾，1 = 音符结束，2 = 音符开始（先关后开，避免同音高黏连） */
  order: number;
  bytes: number[];
}

function trackChunk(events: Event[]): number[] {
  const sorted = [...events].sort((a, b) => a.tick - b.tick || a.order - b.order);
  const body: number[] = [];
  let last = 0;
  for (const e of sorted) {
    body.push(...vlq(e.tick - last), ...e.bytes);
    last = e.tick;
  }
  body.push(...vlq(0), 0xff, 0x2f, 0x00); // End of Track
  return [...str("MTrk"), ...u32(body.length), ...body];
}

/**
 * 把工程编码成 MIDI 字节。ppq / 速度 / 拍号 / 每条轨道的音符（含通道、力度、tick 起止）都会写入；
 * 工程里没有音符时仍会写一个合法的空文件。
 */
export function encodeMidi(d: MidiData): Uint8Array {
  const ppq = Math.min(0x7fff, Math.max(1, Math.round(d.ppq) || 480));

  // 轨道 0：曲名 + 速度表 + 拍号
  const title = str("Aurelia");
  const conductor: Event[] = [{ tick: 0, order: 0, bytes: [0xff, 0x03, ...vlq(title.length), ...title] }];
  for (const t of d.tempos) {
    const uspq = Math.min(0xffffff, Math.max(1, Math.round(t.uspq) || 500000));
    const tick = Math.max(0, Math.round(t.tick));
    if (conductor.some((e) => e.tick === tick && e.bytes[1] === 0x51)) continue;
    conductor.push({ tick, order: 0, bytes: [0xff, 0x51, 0x03, (uspq >> 16) & 0xff, (uspq >> 8) & 0xff, uspq & 0xff] });
  }
  for (const s of d.timeSigs) {
    const den = Math.max(0, Math.log2(Math.max(1, s.den)));
    const bytes = [0xff, 0x58, 0x04, Math.max(1, Math.min(255, s.num)), den & 0xff, 24, 8];
    const tick = Math.max(0, Math.round(s.tick));
    if (conductor.some((e) => e.tick === tick && e.bytes[1] === 0x58)) continue;
    conductor.push({ tick, order: 0, bytes });
  }

  const chunks: number[][] = [trackChunk(conductor)];
  const notesByTrack = new Map<number, typeof d.notes>();
  for (const n of d.notes) {
    const list = notesByTrack.get(n.track);
    if (list) list.push(n);
    else notesByTrack.set(n.track, [n]);
  }

  for (let i = 0; i < d.tracks.length; i++) {
    const events: Event[] = [];
    const nameBytes = str(d.tracks[i].name || `Track ${i + 1}`);
    events.push({ tick: 0, order: 0, bytes: [0xff, 0x03, ...vlq(nameBytes.length), ...nameBytes] });
    for (const n of notesByTrack.get(i) ?? []) {
      const ch = (n.channel ?? 0) & 0x0f;
      const start = Math.max(0, Math.round(n.startTick));
      const end = Math.max(start + 1, Math.round(n.startTick + n.durTick));
      const vel = Math.max(1, Math.min(127, Math.round(n.vel)));
      events.push({ tick: start, order: 2, bytes: [0x90 | ch, n.pitch & 0x7f, vel] });
      events.push({ tick: end, order: 1, bytes: [0x80 | ch, n.pitch & 0x7f, 0x40] });
    }
    chunks.push(trackChunk(events));
  }

  const header = [...str("MThd"), ...u32(6), ...u16(1), ...u16(chunks.length), ...u16(ppq)];
  const out: number[] = [...header, ...chunks.flat()];
  return Uint8Array.from(out);
}
