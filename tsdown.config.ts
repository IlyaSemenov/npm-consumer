import { defineConfig } from "tsdown"

export default defineConfig({
  entry: ["src/index.ts"],
  format: "esm",
  dts: true,
  // The declarations use `AsyncDisposable`; the build removes library references of the sources.
  banner: { dts: '/// <reference lib="esnext.disposable" />' },
  exports: true,
  publint: true,
  attw: {
    profile: "esm-only",
  },
})
