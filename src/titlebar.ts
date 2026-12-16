/**
 * 去掉系统标题栏之后的窗口控制（最小化 / 最大化 / 关闭 + 拖动窗口 + 双击最大化）。
 * 只在 Tauri 桌面窗口里生效；浏览器里什么都不做。
 * 依赖：tauri.conf.json 里 app.withGlobalTauri = true、窗口 decorations = false，
 * 以及 capabilities 里的 core:window:* 权限（见 patch 的 apply.mjs）。不需要装 @tauri-apps/api。
 */
interface TauriWindow {
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  isMaximized(): Promise<boolean>;
  startDragging(): Promise<void>;
  onResized(cb: () => void): Promise<() => void>;
}
const tauri = (window as unknown as { __TAURI__?: { window?: { getCurrentWindow(): TauriWindow } } }).__TAURI__;

if (tauri?.window) {
  const win = tauri.window.getCurrentWindow();
  document.documentElement.classList.add("tauri");

  const bar = document.createElement("div");
  bar.id = "winctl";
  bar.className = "ui";
  bar.innerHTML =
    '<button type="button" class="w-min" aria-label="Minimize" title="Minimize"></button>' +
    '<button type="button" class="w-max" aria-label="Maximize" title="Maximize"></button>' +
    '<button type="button" class="w-close" aria-label="Close" title="Close"></button>';
  document.body.appendChild(bar);

  const maxBtn = bar.querySelector(".w-max") as HTMLElement;
  const syncMax = () =>
    win
      .isMaximized()
      .then((m) => {
        maxBtn.classList.toggle("is-max", m);
        maxBtn.title = m ? "Restore" : "Maximize";
      })
      .catch(() => {});
  (bar.querySelector(".w-min") as HTMLElement).onclick = () => void win.minimize();
  maxBtn.onclick = () => void win.toggleMaximize().then(syncMax);
  (bar.querySelector(".w-close") as HTMLElement).onclick = () => void win.close();
  void win.onResized(syncMax).catch(() => {});
  void syncMax();

  // 拖动窗口：只在顶栏真正的空白处按下左键。
  // 注意不能只看 button：SAVE / SNAP / 文件下拉的菜单单元格是 <td>，BPM 是 <span>，
  // 这些以前都不在排除列表里，按下去会 startDragging()（Windows 拖拽是模态循环），
  // 鼠标松开后 click 收不到 → 菜单项点了没反应。
  const noDrag =
    "button, input, select, textarea, a, label, canvas, [contenteditable], .no-drag, " +
    ".dd, .dd-menu, .dd > *, table, tr, td, th, " +
    "#bpm, #bpm-wrap, #bpm-input, #note-inspector, #tracks, #status, #time, #session-title, " +
    "#perform-settings, #perform-panel, .transport, #nav, .tools";
  const inDragZone = (t: HTMLElement | null): boolean => {
    if (!t || t.closest(noDrag)) return false;
    return !!t.closest("#hud");
  };
  window.addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    if (inDragZone(e.target as HTMLElement)) void win.startDragging();
  });
  window.addEventListener("dblclick", (e) => {
    if (inDragZone(e.target as HTMLElement)) void win.toggleMaximize().then(syncMax);
  });
}
