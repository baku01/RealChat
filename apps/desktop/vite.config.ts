import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  build: { outDir: "dist", emptyOutDir: true },
  server: { watch: { ignored: ["**/src-tauri/**"] } },
});
