import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  // The Hub runs inside the Onco Tracker, served under /qc/ (see backend.py in the tracker).
  base: "/qc/",
  // This folder (backend/qc_hub/ui) is the Hub's source. "npm run build" writes the finished files straight
  // into frontend/qc-hub/ (index.html, the JS and CSS, no sub-folders); the pictures are in
  // frontend/exome-tracker/assets.
  build: {
    outDir: "../../../frontend/qc-hub", emptyOutDir: true, assetsDir: "",
    // Fixed file names (app.js / app.css) instead of content hashes.
    rollupOptions: { output: { entryFileNames: "app.js", chunkFileNames: "[name].js", assetFileNames: (a) => (a.names?.[0] || a.name || "").endsWith(".css") ? "app.css" : "[name][extname]" } },
  },
  plugins: [react()],
  server: {
    host: true,
    proxy: {
      "/api": "http://127.0.0.1:9000",
    },
  },
});
