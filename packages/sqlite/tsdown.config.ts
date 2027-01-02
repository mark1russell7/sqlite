import { defineConfig } from "tsdown";

// The build for npm: ES modules in build/, with types. The workspace runs the source (main is src/index.ts).
// The entry ./warning does not import node:sqlite, so a command can load it before node:sqlite.
// The entry ./portable imports no module of Node.js, so it operates in a browser too.
// The entry ./tables imports no module at all.
// The entry ./otel is the only file that imports @opentelemetry/api, an optional peer.
export default defineConfig({
  entry: ["src/index.ts", "src/warning.ts", "src/portable.ts", "src/otel.ts", "src/tables.ts"],
  outDir: "build",
  format: "esm",
  platform: "node",
  fixedExtension: false,
  sourcemap: true,
  dts: true,
  // One output file for each source file: with `sideEffects: false`, a bundler drops each file that a user does not import.
  unbundle: true,
  // The build copies three parts of other packages into build/inlined/, so the package keeps no dependency at run time:
  // the version order of package-id, the typed reads of optional and the text of an error of text. The bundler drops the rest. The option names each package that the build copies: a new one fails.
  deps: { onlyBundle: ["@mark1russell7/optional", "@mark1russell7/package-id", "@mark1russell7/text"] },
  outputOptions: { entryFileNames: ({ name }) => (name.includes("node_modules") ? `inlined/${name.replace(/^.*node_modules\/(?:@[^/]+\/)?([^/]+)\/.*$/, "$1")}.js` : "[name].js") },
  publint: true,
});
