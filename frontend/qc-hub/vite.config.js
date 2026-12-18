import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  // The Hub runs inside the Onco Tracker, served under /qc/ (see backend.py in the tracker).
  base: "/qc/",
  // No "assets" folder inside dist: the built JS and CSS sit next to index.html (the pictures are in
  // frontend/exome-tracker/assets).
  build: { assetsDir: "" },
  plugins: [react()],
  server: {
    host: true,
    proxy: {
      "/api": "http://127.0.0.1:9000",
    },
  },
});
