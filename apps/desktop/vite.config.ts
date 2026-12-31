import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  // Fontes embutidas no CSS como `data:` seriam barradas pela política de segurança do app.
  build: { outDir: "dist", emptyOutDir: true, assetsInlineLimit: 0 },
  server: { watch: { ignored: ["**/src-tauri/**"] } },
});
