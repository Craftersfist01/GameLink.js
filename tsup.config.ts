import { defineConfig } from "tsup";

export default defineConfig({
  entry: { gamelink: "src/index.ts" },
  format: ["esm", "cjs", "iife"],
  globalName: "GameLink",
  dts: true,
  sourcemap: true,
  clean: true,
  minify: true,
  treeshake: true,
  outDir: "dist",
  outExtension({ format }) {
    if (format === "iife") return { js: ".global.js" };
    if (format === "cjs") return { js: ".cjs" };
    return { js: ".js" };
  }
});