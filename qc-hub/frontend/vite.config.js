import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  // The Hub runs inside the Onco Tracker, served under /qc/ (see backend.py in the tracker).
  base: "/qc/",
  plugins: [react()],
  server: {
    host: true,
    proxy: {
      "/api": "http://127.0.0.1:9000",
    },
  },
});
