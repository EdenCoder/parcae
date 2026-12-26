import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  clean: true,
  target: "es2022",
  platform: "node",
  splitting: true,
  treeshake: true,
  external: [
    "@parcae/model",
    "knex",
    "socket.io",
    "bullmq",
    "ioredis",
  ],
});
