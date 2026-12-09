import path from "node:path";
import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  root: import.meta.dirname,
  base: "/cloud/",
  plugins: [preact(), tailwindcss()],
  build: {
    outDir: path.resolve(import.meta.dirname, "../.assets/cloud"),
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
  },
});
