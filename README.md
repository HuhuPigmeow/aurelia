# Aurelia

开源 · 非营利 · 免费的 MIDI 可视化桌面工具。  
An open-source, free, minimalist MIDI visualizer desktop app.

[English](#english-guide) | [中文](#中文说明) | [Releases](https://github.com/HuhuPigmeow/aurelia/releases)

---

## English Guide

### What's New in v1.0.3
- **Custom save location for all exports**: All `SAVE` exports (MIDI / MP4 / WAV / Project) now open a native Save As dialog in the desktop app with remembered save folder and chunked writing (falling back to File System Access API / browser download in browser mode).
- **`SAVE → MP4` submenu**: Moved `60 FPS video` and `Original quality` toggles into an expandable `SAVE → MP4` submenu.
- **Cleaner Project save toast**: Project export notifications now display file size without note count.

### What's New in v1.0.2
- **Fixed-page playback fix**: Paged mode no longer skips blank pages or empty sections—page turns advance strictly by bar without unexpectedly seeking the audio.
- **`.alp` project format & file association**: Project files now use `.alp` (with backward compatibility for `.brp`), register HKCU file associations with the app icon, and support opening directly via double-click or command line (no console popup on startup).
- **MP4 export options**: Added **60 FPS video** (30 / 60 fps toggle) and **Original quality** (60 Mbps) presets.
- **Export toast details**: MIDI and project save notifications now show note count and file size.

### What's New in v1.0.1
- **Offline 60fps MP4 Export**: Switched from real-time capture to deterministic frame-by-frame rendering (1/60s fixed step) with offline 48kHz AAC audio muxing (`mp4-muxer`), offline 2048-point FFT spectrum, and progress percentage toast—eliminating frame drops and audio/video drift.

### Top Bar & Playback Controls

- **Audio Toggles**: **MIDI ON/OFF** and **AUDIO ON/OFF** in the top bar operate independently, letting you mute or unmute the built-in piano instrument and imported audio tracks separately.

### Piano Roll

- **Scroll vertically**: Mouse wheel
- **Pan horizontally**: `Shift` + mouse wheel, or drag with the **middle mouse button**
- **Zoom horizontally**: `Ctrl` + mouse wheel
- **Zoom vertically**: `Ctrl` + `Shift` + mouse wheel
- **Quick navigation**: Click/drag in the top overview bar to jump, or drag its left/right edges to zoom the viewport

#### Performance Options Panel
- **STAGE**:
  - **Notes**: Show/hide MIDI notes on the main canvas.
  - **Note density**: Show/hide the bottom full-track velocity overview bar (click/drag to seek).
  - **Audio waveform**: Show/hide the imported audio waveform (played portion turns gold).
  - **Playhead**: Show/hide the vertical playhead line (notes still animate with press and highlight feedback when hidden).
- **HARMONY**:
  - **Chord names**: Show/hide real-time chord names (displayed only while playing with MIDI sound enabled).
  - **Church mode**: Show the corresponding church mode in the center of the circle of fifths.
  - **Circle of fifths**: Show/hide the circle of fifths (highlights active pitch classes and shows the estimated key).
  - **Pitch radar**: Show/hide the pitch radar reflecting recent pitch-class energy.
  - **Audio spectrum**: Show/hide the bottom audio spectrum (appears only when an audio track is imported).
- **PASSAGE**:
  - **Continuous scroll**: When off, flips page by page; when on, notes scroll continuously to the left (playhead position is draggable).
  - **Snap to grid**: Toggle whether wheel scrolling snaps to the current `SNAP` grid (`Ctrl` + wheel scrolls faster).
  - **Bars per page**: Set the number of bars shown per page or viewport (default `4`).
- **TIMING**:
  - **MIDI delay (`s`) / or (`× 1/4`)**: Delay MIDI entry in seconds or quarter notes (mutually exclusive—editing one resets the other to zero) to align with audio intros.

### Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Space` | Play / Pause |
| `Ctrl+Z` / `Ctrl+Shift+Z` (`Ctrl+Y`) | Undo / Redo |
| `Ctrl+A` | Select all visible notes |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | Copy / Cut / Paste |
| `Ctrl+B` | Duplicate selected notes |
| `Ctrl+Q` | Quantize to current snap grid |
| `Delete` | Delete selected notes |
| `Alt` (hold while dragging) | Temporarily disable snapping |
| `F` | Fit full track to view |
| `P` | Show / hide right stats panel in Performance view |
| `H` | Hide / show all UI |

### License & Credits

- Code: [MIT](LICENSE)
- Piano samples: **Salamander Grand Piano V3** by Alexander Holm, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) — see [`public/piano/v3/CREDITS.txt`](public/piano/v3/CREDITS.txt)

---

## 中文说明

### v1.0.3 更新
- **全部导出支持自选保存目录**：所有 `SAVE` 导出（MIDI / MP4 / WAV / 工程文件）在桌面端均弹出原生「另存为」对话框，支持记忆上次保存目录与分块写入（浏览器模式自动走 `showSaveFilePicker` 或回退下载）。
- **`SAVE → MP4` 展开子栏**：`60 FPS video` 与 `Original quality` 移入 `SAVE → MP4` 展开子栏中统一设置。
- **工程导出提示精简**：工程保存完成提示去掉音符数，仅显示文件大小。

### v1.0.2 更新
- **固定分页修复**：分页播放不再跳过空白页/空白段，严格按小节换页，避免音频被意外 seek 跳过。
- **`.alp` 工程格式与文件关联**：工程文件后缀改为 `.alp`（兼容读取旧 `.brp`）；注册 HKCU 文件关联与图标，支持双击或命令行直接打开（启动时不再闪控制台弹窗）。
- **MP4 导出选项增强**：新增 **60 FPS video**（30 / 60 帧切换）与 **Original quality**（60 Mbps 原画档）两个选项。
- **导出提示完善**：MIDI 与工程保存提示新增音符数与文件大小。

### v1.0.1 更新
- **MP4 离线逐帧渲染（稳定 60fps）**：由实时录屏改为固定 1/60 秒步进的离线逐帧渲染，音频同步离线渲染并编码为 AAC 后经 `mp4-muxer` 封装（含 2048 点离线 FFT 频谱与进度百分比提示），不再掉帧或音画不同步。

### 顶部与播放控制

- **声音开关**：顶栏 **MIDI ON/OFF** 与 **AUDIO ON/OFF** 相互独立，可单独开关内置钢琴音源或导入的音频轨。

### 钢琴卷帘页

- **上下滚动**：鼠标滚轮
- **左右平移**：`Shift` + 滚轮，或按住**鼠标中键**拖动
- **横向缩放**：`Ctrl` + 滚轮
- **纵向缩放**：`Ctrl` + `Shift` + 滚轮
- **快速定位**：使用顶部「轨道总览栏」点击/拖动跳转，或拖其左右边缘缩放视野

#### 演奏页设置面板
- **STAGE**：
  - **Notes**：显示/隐藏主画面 MIDI 音符。
  - **Note density**：显示/隐藏底部全曲力度概览条（可点击/拖动跳转）。
  - **Audio waveform**：显示/隐藏导入音频的波形（已播部分变金）。
  - **Playhead**：显示/隐藏竖直播放线（隐藏后音符仍保留下沉与提亮反馈）。
- **HARMONY**：
  - **Chord names**：显示/隐藏实时和弦名（仅在播放且 MIDI 发声开启时显示）。
  - **Church mode**：在五度圈圆心额外显示对应的教会调式。
  - **Circle of fifths**：显示/隐藏五度圈（点亮当前发声音级并显示全曲调性）。
  - **Pitch radar**：显示/隐藏展示近期音级能量的音高雷达。
  - **Audio spectrum**：显示/隐藏底部音频频谱（仅在导入音频后出现）。
- **PASSAGE**：
  - **Continuous scroll**：关为按页整页翻动，开为音符连续向左流动（播放线位置可拖动）。
  - **Snap to grid**：滚轮调进度时是否对齐当前 `SNAP` 网格（`Ctrl` + 滚轮加速）。
  - **Bars per page**：设置每页或当前视野显示的小节数（默认 `4`）。
- **TIMING**：
  - **MIDI delay（`s`）/ or（`× 1/4`）**：分别按秒或四分音符设置 MIDI 延后进入时间（两项互斥，改其一另一个归零），用于对齐带前奏的音频轨。

### 快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Space` | 播放 / 暂停 |
| `Ctrl+Z` / `Ctrl+Shift+Z`（`Ctrl+Y`） | 撤销 / 重做 |
| `Ctrl+A` | 全选当前可见音符 |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | 复制 / 剪切 / 粘贴 |
| `Ctrl+B` | 复制所选音符 |
| `Ctrl+Q` | 按当前吸附网格量化 |
| `Delete` | 删除选中音符 |
| `Alt`（按住拖动） | 临时关闭吸附 |
| `F` | 适应全曲视图 |
| `P` | 显示 / 隐藏演奏页右侧统计面板 |
| `H` | 隐藏 / 显示全部界面 |

### 许可与致谢

- 代码：[MIT](LICENSE)
- 钢琴采样：**Salamander Grand Piano V3**（Alexander Holm 录制），[CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) — 详见 [`public/piano/v3/CREDITS.txt`](public/piano/v3/CREDITS.txt)
