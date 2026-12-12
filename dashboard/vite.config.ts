import { defineConfig } from "vite";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const root = dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  root,
  base: "./",
  publicDir: resolve(root, "public"),
  build: { outDir: resolve(root, "dist"), emptyOutDir: true },
  server: { port: 5173 },
});
