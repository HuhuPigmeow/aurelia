import { defineConfig } from "vite";

// Tauri 开发服务器固定端口 1420
export default defineConfig({
  clearScreen: false,
  // 编辑器的原子写入会在项目根建临时目录/文件（如 .AGENTS.md.1234.tmpdir），
  // 某些 Windows 目录（桌面、被同步/占用的文件）上 watcher 会 EBUSY 崩掉，直接忽略它们
  server: {
    port: 1420,
    strictPort: true,
    // 只忽略编辑器的原子写入临时文件；不能忽略 public/（Vite 靠 watcher 知道哪些是静态资源，
    // 忽略了 /piano/*.ogg 会被当成路由而落到 index.html）
    watch: { ignored: ["**/.*.tmp", "**/.*.tmpdir/**", "**/.*-tmp-*"] },
  },
  build: { target: "es2022", chunkSizeWarningLimit: 1000 },
});
