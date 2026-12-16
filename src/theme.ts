// 全局视觉主题：羊皮纸底 · 香槟金 · 深炭灰；古典衬线字体。
// 画布（卷帘 / 统计面板）与 DOM 共用这套值，保证界面统一；支持浅色 / 暗色两套。
export type ThemeMode = "light" | "dark";

const LIGHT = {
  paper: "#F9F8F6",
  paperTop: "#FBFAF7",
  paperBottom: "#F5F2EA",
  panel: "#F5F0E4",
  panelDeep: "#EFE8D8",
  ink: "#2C2C2C",
  inkRgb: "44,44,44",
  paperRgb: "249,248,246",
  ink70: "rgba(44,44,44,0.70)",
  ink55: "rgba(44,44,44,0.55)",
  ink42: "rgba(44,44,44,0.42)",
  ink32: "rgba(44,44,44,0.32)",
  ink22: "rgba(44,44,44,0.22)",
  ink14: "rgba(44,44,44,0.14)",
  ink09: "rgba(44,44,44,0.09)",
  ink05: "rgba(44,44,44,0.05)",
  ink03: "rgba(44,44,44,0.03)",
  gold: "#C5A059",
  goldBright: "#D9B76B",
  goldDeep: "#A6853E",
  gold65: "rgba(197,160,89,0.65)",
  gold45: "rgba(197,160,89,0.45)",
  gold30: "rgba(197,160,89,0.30)",
  gold18: "rgba(197,160,89,0.18)",
  gold10: "rgba(197,160,89,0.10)",
};

// 暗色：不是纯黑，是带一点暖意的深炭（和浅色的纸白一样“有深度”）
const DARK = {
  paper: "#171512",
  paperTop: "#1D1A16",
  paperBottom: "#100F0D",
  panel: "#201D18",
  panelDeep: "#262219",
  ink: "#EDE7DA",
  inkRgb: "237,231,218",
  paperRgb: "23,21,18",
  ink70: "rgba(237,231,218,0.72)",
  ink55: "rgba(237,231,218,0.56)",
  ink42: "rgba(237,231,218,0.44)",
  ink32: "rgba(237,231,218,0.34)",
  ink22: "rgba(237,231,218,0.24)",
  ink14: "rgba(237,231,218,0.16)",
  ink09: "rgba(237,231,218,0.10)",
  ink05: "rgba(237,231,218,0.06)",
  ink03: "rgba(237,231,218,0.04)",
  gold: "#C9A45E",
  goldBright: "#E4C583",
  goldDeep: "#B8914B",
  gold65: "rgba(201,164,94,0.68)",
  gold45: "rgba(201,164,94,0.48)",
  gold30: "rgba(201,164,94,0.32)",
  gold18: "rgba(201,164,94,0.20)",
  gold10: "rgba(201,164,94,0.12)",
};

export const T: typeof LIGHT = { ...LIGHT };

let mode: ThemeMode = "light";

/** 当前是否为暗色（画布里的音符配色等要据此分支） */
export const isDark = () => mode === "dark";

/** 当前主题下的墨色（带透明度）：替换到处硬编码的 rgba(44,44,44,a) */
export const ink = (alpha: number) => `rgba(${T.inkRgb},${alpha})`;

/** 当前主题下的纸色（带透明度）：用来做“蒙一层纸”的遮罩 */
export const paper = (alpha: number) => `rgba(${T.paperRgb},${alpha})`;

/** 切换主题：只改数据与 DOM 变量，重绘由调用方负责 */
export function setTheme(next: ThemeMode) {
  mode = next;
  Object.assign(T, next === "dark" ? DARK : LIGHT);
  tileEl = null;
  const root = document.documentElement;
  root.dataset.theme = next;
  root.style.setProperty("--ivory", T.paper);
  root.style.setProperty("--ivory-top", T.paperTop);
  root.style.setProperty("--ivory-bottom", T.paperBottom);
  root.style.setProperty("--panel", T.panel);
  root.style.setProperty("--ink", T.ink);
  root.style.setProperty("--gold", T.gold);
  root.style.setProperty("--gold-bright", T.goldBright);
  root.style.setProperty("--gold-deep", T.goldDeep);
}
export const themeMode = () => mode;

export const FONT_DISPLAY = '"Cormorant Garamond", Georgia, "Times New Roman", serif';
export const FONT_TEXT = '"Spectral", Georgia, "Times New Roman", serif';

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * 画布渲染倍率（超采样）：桌面窗口里至少 2×，细线、音符边缘和画布上的文字会明显更干净。
 * 由浏览器把 2× 的位图缩到 CSS 尺寸显示；系统本身是 2× 屏时就按 2× 走，不做 4×。
 * 面积特别大的窗口（4K 全屏）按 ~16M 设备像素封顶，避免软件光栅化掉帧：
 * 2560 宽的窗口（≈3.6M CSS 像素）正好吃满 2×，4K 全屏会自动降到 1.4× 左右。
 */
export function renderScale(width: number, height: number): number {
  const base = Math.max(2, window.devicePixelRatio || 1);
  const cssArea = Math.max(width * height, 1);
  const capped = Math.sqrt(16_000_000 / cssArea);
  return Math.max(1, Math.min(base, capped));
}

/** canvas 字体（含字间距；Chromium 支持 ctx.letterSpacing） */
export function setFont(
  ctx: CanvasRenderingContext2D,
  size: number,
  family: string = FONT_TEXT,
  weight: number = 400,
  spacing: number = 0,
) {
  ctx.font = `${weight} ${size}px ${family}`;
  const styled = ctx as CanvasRenderingContext2D & { letterSpacing?: string };
  if ("letterSpacing" in ctx) styled.letterSpacing = `${spacing}px`;
}

/** 菱形装饰：巴洛克风格里最节制的点缀 */
export function diamond(ctx: CanvasRenderingContext2D, x: number, y: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
}

// ---------- 羊皮纸底 ----------
// 一个极淡的颗粒 + 纤维纹理，用屏幕坐标平铺，多个画布拼在一起时看不出接缝。
let tileEl: HTMLCanvasElement | null = null;

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function paperTile(): HTMLCanvasElement {
  if (tileEl) return tileEl;
  const dark = isDark();
  const size = 320;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const g = c.getContext("2d")!;
  const rand = mulberry32(0x51e6);
  for (let i = 0; i < 2400; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const lighter = rand() > 0.45;
    const a = 0.05 + rand() * 0.10;
    g.fillStyle = dark
      ? lighter ? `rgba(226,206,166,${a * 0.8})` : `rgba(0,0,0,${a})`
      : lighter ? `rgba(255,253,246,${a + 0.25})` : `rgba(120,98,58,${a})`;
    g.fillRect(x, y, 1, 1);
  }
  for (let i = 0; i < 22; i++) {
    const y = rand() * size;
    g.strokeStyle = dark ? `rgba(198,168,108,${0.02 + rand() * 0.03})` : `rgba(126,104,66,${0.02 + rand() * 0.03})`;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, y);
    g.bezierCurveTo(size * 0.3, y + (rand() - 0.5) * 5, size * 0.7, y + (rand() - 0.5) * 5, size, y);
    g.stroke();
  }
  tileEl = c;
  return c;
}

/**
 * 把羊皮纸做成页面背景（只生成一次）。画布每帧只需清空成透明，不用再整屏重绘纹理 + 渐变：
 * 高分屏下后者占了每帧一半以上的时间。背景用 fixed 对齐窗口，多块画布之间天然没有接缝。
 */
export function installPaperBackground() {
  const src = paperTile();
  const baked = document.createElement("canvas");
  baked.width = src.width;
  baked.height = src.height;
  const g = baked.getContext("2d")!;
  g.globalAlpha = 0.42;
  g.drawImage(src, 0, 0);
  const url = baked.toDataURL("image/png");
  const s = document.body.style;
  s.backgroundColor = T.paper;
  s.backgroundImage = `url(${url}), linear-gradient(to bottom, ${T.paperTop} 0%, ${T.paper} 50%, ${T.paperBottom} 100%)`;
  s.backgroundSize = `${src.width}px ${src.height}px, 100% 100%`;
  s.backgroundRepeat = "repeat, no-repeat";
  s.backgroundAttachment = "fixed, fixed";
}

/** 画布铺底：透明画布，直接清空（纸面由 installPaperBackground 提供） */
export function paintPaper(ctx: CanvasRenderingContext2D, w: number, h: number, _originX?: number, _originY?: number) {
  ctx.clearRect(0, 0, w, h);
}

/** 带纸面的不透明版本：录屏/导出（captureStream）时画布需要自带底色，届时用它 */
export function paintPaperOpaque(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  originX: number,
  originY: number,
) {
  const viewH = Math.max(window.innerHeight || h, 1);
  const grad = ctx.createLinearGradient(0, -originY, 0, viewH - originY);
  grad.addColorStop(0, T.paperTop);
  grad.addColorStop(0.5, T.paper);
  grad.addColorStop(1, T.paperBottom);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  const pattern = ctx.createPattern(paperTile(), "repeat");
  if (!pattern) return;
  ctx.save();
  ctx.translate(-originX, -originY);
  ctx.globalAlpha = 0.42;
  ctx.fillStyle = pattern;
  ctx.fillRect(originX, originY, w, h);
  ctx.restore();
}
