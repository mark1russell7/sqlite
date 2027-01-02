import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { changedPaths, closureOf, codeOf, importsOf, inputsOfEach, lockReason, manifestChanges, onlyPins, opaqueImports, planOf, planTable, programsOf, type LockReader, type Table } from "./gate-walk.ts";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** This function writes a small repository with a root package and one package `tool`. */
function repository(files: Readonly<Record<string, string>> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "gate-walk-"));
  folders.push(root);
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "root", devDependencies: { loaded: "1.0.0", other: "1.0.0", tool: "workspace:*" } }),
    "pnpm-workspace.yaml": 'packages:\n  # The packages\n  - "."\n  - "packages/*"\n\noverrides:\n  - none\n',
    "packages/tool/package.json": JSON.stringify({ name: "tool", scripts: { gate: "node bench/run.ts --fast" }, exports: { ".": { types: "./build/index.d.ts", import: "./build/index.js" } } }),
    "packages/tool/src/index.ts": 'export { deep } from "./deep.js";\nexport type { Gone } from "./gone.js";\n',
    "packages/tool/src/deep.ts": 'import { one } from "npm-one/entry";\nexport const deep = one;\n',
    "packages/tool/bench/run.ts": 'import "../src/deep.ts";\n',
    "bench/run.ts": 'import { deep } from "tool";\nconst CHILD = new URL("./child.ts", import.meta.url);\n// "./comment.ts" is no input\nconst glob = "src/**/*.ts";\n',
    "bench/child.ts": 'const data = "bench/data.json";\nconst peer = "loaded";\n',
    "bench/data.json": "{}",
    "bench/comment.ts": "",
    "src/free.ts": "",
    ".github/workflows/run.yml": "jobs:\n  run:\n    steps:\n      # node bench/comment.ts\n      - run: node bench/run.ts measure\n",
    ".github/workflows/script.yml": "      - run: pnpm --filter tool run gate | tee out.txt\n",
    ...files,
  };
  for (const [file, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

const TABLE: Table = {
  gates: [
    { id: "run", workflow: ".github/workflows/run.yml" },
    { id: "script", workflow: ".github/workflows/script.yml", files: ["data/"] },
  ],
  plan: [".github/workflows/gates.yml"],
  known: [/\.md$/, /^(?:src|bench|packages|\.github)\//, /^pnpm-lock\.yaml$/],
  opaque: {},
};

/** This function gives the gates that a change starts. */
function started(root: string, changed: readonly string[], lock: () => string | undefined = () => undefined, table: Table = TABLE): string[] {
  return [...planOf(table, inputsOfEach(root, table), changed, lock)].flatMap(([id, reason]) => (reason === undefined ? [] : [id]));
}

describe("the text of a source file", () => {
  it("loses its comments, and keeps the strings with the marks of a comment", () => {
    expect(codeOf('const a = "src/**/*.ts"; // one\n/* two */const b = "https://x";')).toBe('const a = "src/**/*.ts"; \nconst b = "https://x";');
  });

  it("gives the imports at run time", () => {
    const text = 'import a from "a";\nimport {\n  b,\n} from "./b.ts";\nimport type { C } from "c";\nexport * from "d";\nimport "e";\nconst f = await import("f");\ntype G = typeof import("g");\n// import h from "h";\n';
    expect(importsOf(text)).toEqual(["a", "./b.ts", "d", "e", "f"]);
    expect(opaqueImports(text)).toBe(0);
  });

  it("counts the imports that the walk cannot read", () => {
    expect(opaqueImports('await import(NAME);\nconst load = createRequire(import.meta.url);\nnew Worker(url);\nrequire("x");\nimport.meta.resolve("y");\n')).toBe(5);
  });
});

describe("the walk", () => {
  it("goes through the packages of the workspace, from a file of build to its source, and through the strings", () => {
    const { files, npm } = closureOf(repository(), ["bench/run.ts"]);
    expect(files).toEqual(["bench/child.ts", "bench/data.json", "bench/run.ts", "packages/tool/package.json", "packages/tool/src/deep.ts", "packages/tool/src/index.ts"]);
    expect(Object.fromEntries(npm)).toEqual({ ".": ["loaded"], "packages/tool": ["npm-one"] });
  });

  it("fails for a file that is gone, for an import that it cannot read, and for an entry that a manifest does not name", () => {
    expect(() => closureOf(repository({ "bench/child.ts": 'import "./gone.ts";' }), ["bench/run.ts"])).toThrow("no file bench/gone.ts");
    expect(() => closureOf(repository({ "bench/child.ts": "await import(NAME);" }), ["bench/run.ts"])).toThrow("has 1 imports");
    expect(() => closureOf(repository({ "bench/child.ts": 'import "tool/gone";' }), ["bench/run.ts"])).toThrow("no file for ./gone");
    expect(() => closureOf(repository({ "bench/child.ts": 'import "#inner";' }), ["bench/run.ts"])).toThrow("#inner");
  });

  it("accepts the known count of the imports that it cannot read", () => {
    const root = repository({ "bench/child.ts": "await import(NAME);" });
    expect(closureOf(root, ["bench/child.ts"], { opaque: { "bench/child.ts": 1 } }).files).toEqual(["bench/child.ts"]);
  });

  it("does not read an import in the text of a string, and counts it", () => {
    const text = `const TEST = 'await import("./gone.ts");';\n`;
    expect(importsOf(text)).toEqual([]);
    expect(opaqueImports(text)).toBe(1);
  });

  it("leaves out a file aside that a string names, and keeps it as an import", () => {
    const table = { opaque: {}, aside: [/^bench\/child\.ts$/] };
    expect(closureOf(repository(), ["bench/run.ts"], table).files).not.toContain("bench/child.ts");
    expect(closureOf(repository({ "bench/run.ts": 'import "./child.ts";' }), ["bench/run.ts"], table).files).toContain("bench/child.ts");
  });

  it("starts at the programs of a workflow, also behind a script of a package", () => {
    const root = repository();
    expect(programsOf(root, "# node bench/comment.ts\n  description: More flags of Node.js\n- run: node bench/run.ts x\n")).toEqual(["bench/run.ts"]);
    expect(programsOf(root, "  working-directory: packages/tool\n  run: node bench/run.ts | tee a.txt")).toEqual(["bench/run.ts"]);
    expect(programsOf(root, "- run: pnpm --filter tool run gate")).toEqual(["packages/tool/bench/run.ts", "packages/tool/package.json"]);
    expect(() => programsOf(root, "- run: node bench/gone.ts")).toThrow("bench/gone.ts");
    expect(() => programsOf(root, "- run: pnpm --filter tool run gone")).toThrow("gone of tool");
  });
});

describe("the plan", () => {
  it("starts only the gates that read a changed file", () => {
    const root = repository();
    expect(started(root, ["bench/data.json"])).toEqual(["run"]);
    expect(started(root, ["packages/tool/bench/run.ts"])).toEqual(["script"]);
    expect(started(root, ["packages/tool/src/deep.ts"])).toEqual(["run", "script"]);
    expect(started(root, ["data/new.json"])).toEqual(["script"]);
    expect(started(root, ["src/free.ts", "bench/comment.ts", "README.md"])).toEqual([]);
  });

  it("starts each gate for a path that it does not know, and for a change of the plan", () => {
    const root = repository();
    expect(started(root, ["new-tool.config.xyz"])).toEqual(["run", "script"]);
    expect(started(root, ["README.md", ".github/workflows/gates.yml"])).toEqual(["run", "script"]);
  });

  it("starts a gate whose walk fails, also for a change that no gate reads", () => {
    const root = repository({ "bench/child.ts": "await import(NAME);" });
    expect(started(root, ["README.md"])).toEqual(["run"]);
    expect(planTable(planOf(TABLE, inputsOfEach(root, TABLE), ["README.md"], () => undefined))).toContain("| run | yes | the walk failed");
  });

  it("cuts the files of a gate to a part of the repository", () => {
    const table: Table = { ...TABLE, gates: [{ id: "run", workflow: ".github/workflows/run.yml", within: ["bench/run"] }] };
    expect(started(repository(), ["bench/child.ts"], undefined, table)).toEqual([]);
    expect(started(repository(), ["bench/run.ts"], undefined, table)).toEqual(["run"]);
  });

  it("reads the programs of an action of the repository, and leaves out a program aside", () => {
    const root = repository({ ".github/workflows/run.yml": "      - uses: ./.github/actions/part\n", ".github/actions/part/action.yml": "    - run: node bench/run.ts\n    - run: node src/free.ts\n" });
    expect(started(root, ["bench/data.json"])).toEqual(["run"]);
    expect(started(root, [".github/actions/part/action.yml"])).toEqual(["run"]);
    expect(started(root, ["src/free.ts"], undefined, { ...TABLE, aside: [/^src\/free\.ts$/] })).toEqual([]);
  });

  it("asks the reader of the lock file only when the lock file changed", () => {
    expect(started(repository(), ["pnpm-lock.yaml"], () => "a package")).toEqual(["run", "script"]);
    expect(started(repository(), ["README.md"], () => "a package")).toEqual([]);
  });
});

describe("the lock file", () => {
  /** A reader of a text with one package on each line. It gives the lines that the two texts do not share. */
  const reader: LockReader = {
    parsePnpmLock: (text) => ({ importers: new Map([[".", { packages: text.split("\n") }]]) }),
    closureChange(before, after, roots) {
      const lines = (lock: typeof before): string[] => roots.flatMap((root) => [...(lock.importers.get(root)?.packages ?? [])]);
      return { settings: [], packages: lines(after).filter((line) => !lines(before).includes(line)).map((purl) => ({ purl })) };
    },
  };
  const npm = new Map([[".", ["@a/one"]]]);

  it("starts a gate for a new version of a package that the gate imports, and for no other package", () => {
    expect(lockReason(reader, "@a/one@1\ntwo@1", "@a/one@2\ntwo@1", npm)).toBe("@a/one@2 in pnpm-lock.yaml");
    expect(lockReason(reader, "@a/one@1\ntwo@1", "@a/one@1\ntwo@2", npm)).toBeUndefined();
    expect(lockReason(reader, "a", "b", new Map())).toBeUndefined();
  });

  it("starts a gate with no reader, and when the lock file does not hold a package of the gate", () => {
    expect(lockReason(undefined, "", "", npm)).toContain("no reader");
    expect(lockReason(reader, "two@1", "@a/one@1", npm)).toContain("the reader failed");
  });
});

/** This function gives the line of a diff with a pin of an action. */
function pinLine(sign: string, commit: string): string {
  return `${sign}      - uses: actions/checkout@${commit.repeat(40)} # v7`;
}

describe("the changed paths", () => {
  it("know a diff with only new pins of actions", () => {
    expect(onlyPins(["--- a/x", "+++ b/x", pinLine("-", "a"), pinLine("+", "b")].join("\n"))).toBe(true);
    expect(onlyPins([pinLine("-", "a"), pinLine("+", "b"), "+      - run: exit 0"].join("\n"))).toBe(false);
    expect(onlyPins([pinLine("+", "b")].join("\n"))).toBe(false);
    expect(onlyPins("")).toBe(false);
  });

  it("leave out a caller with only new pins, and a manifest with only a new version", () => {
    const shown: Readonly<Record<string, string>> = { "a:package.json": '{"name":"x","version":"1"}', "b:package.json": '{"name":"x","version":"2"}' };
    const git = (...args: readonly string[]): string => {
      if (args[0] === "show") return shown[args[1] ?? ""] ?? "{}";
      return args[1] === "--name-only" ? ".github/workflows/gates.yml\npackage.json\nsrc/free.ts\n" : [pinLine("-", "a"), pinLine("+", "b")].join("\n");
    };
    expect(changedPaths(git, TABLE, "a", "b")).toEqual(["src/free.ts"]);
    expect(manifestChanges('{"exports":"./a.js"}', '{"exports":"./b.js"}')).toBe(true);
    expect(manifestChanges(undefined, "{}")).toBe(true);
  });
});
