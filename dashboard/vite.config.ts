import { fileURLToPath } from "node:url";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const apiPort = process.env.PORT ?? "4280";

export default defineConfig({
  root: "web",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./web/src", import.meta.url)) } },
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    rolldownOptions: {
      // The timings notice is informational and varies run to run; keep build output to real problems.
      checks: { pluginTimings: false },
      output: {
        // Vendors in their own long-lived chunks; the app chunk is what changes between builds.
        codeSplitting: {
          groups: [
            { name: "react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            { name: "motion", test: /node_modules[\\/](motion|motion-dom|motion-utils|framer-motion)[\\/]/ },
            { name: "ui", test: /node_modules[\\/](@base-ui|@floating-ui|lucide-react|tabbable|use-sync-external-store)[\\/]/ },
            { name: "d3", test: /node_modules[\\/](d3-[a-z-]+|internmap)[\\/]/ },
          ],
        },
      },
    },
  },
  server: { proxy: { "/api": `http://127.0.0.1:${apiPort}` } },
});
