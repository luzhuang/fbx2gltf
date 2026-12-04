import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  build: {
    outDir: "dist",
    rollupOptions: {
      output: {
        manualChunks: {
          three: ["three"],
          galacean: ["@galacean/engine"],
        },
      },
    },
  },
});
