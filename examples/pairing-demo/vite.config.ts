import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  server: {
    host: "0.0.0.0",
    port: 4173
  },
  build: {
    outDir: "dist",
    emptyOutDir: true
  }
});
