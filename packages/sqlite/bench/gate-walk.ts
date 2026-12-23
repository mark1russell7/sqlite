/**
 * The walk that finds the inputs of a timed gate, and the plan of the gates that a change starts. `gate-plan.ts` holds
 * the gates of this repository.
 *
 * The inputs of a gate are the files that its programs load, thus no hand list says what a gate reads:
 *
 * - The programs are the scripts that the workflow of the gate starts, also through a script of a `package.json` or
 *   through an action of the repository.
 * - {@link closureOf} walks their imports, also into the packages of the workspace. It reads a file of `dist` as its
 *   source in `src`. A type import does not run, thus the walk leaves it out.
 * - A string that names a file of the repository makes that file an input: a fixture, or the program of a child process.
 * - The lock file is an input when it changes a package that the walked files import or name in a string.
 *
 * The plan fails closed. A path that no gate reads and that no known class holds starts each gate. A walk that fails
 * starts its gate. This module imports only `node:` modules, because its job has no installed package.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

/** The name of the lock file. */
export const LOCK = "pnpm-lock.yaml";

/** One timed gate. */
export interface Gate {
  /** The name of the gate in the output `gates`, and of its job in `gates.yml`. No id is a part of another id. */
  readonly id: string;
  /** The workflow with the programs of the gate. */
  readonly workflow: string;
  /** The start files that the workflow does not name. */
  readonly entries?: readonly string[];
  /** The files that the gate reads and that the walk does not reach. A path that ends with `/` is a folder. */
  readonly files?: readonly string[];
  /** The start of each walked path that can start the gate. Without it, each walked file can. */
  readonly within?: readonly string[];
  /** The tools of the root `package.json` that make the measured code, for example the compiler of a build. */
  readonly tools?: readonly string[];
  /** With false, a change of the lock file does not start the gate. */
  readonly lock?: boolean;
}

/** The gates of a repository, and the facts that the plan needs about its files. */
export interface Table {
  readonly gates: readonly Gate[];
  /** The files that decide the plan. A change of one of them starts each gate. */
  readonly plan: readonly string[];
  /** The classes of the paths that the plan knows. Such a path starts only the gates that read it. Any other path starts each gate. */
  readonly known: readonly RegExp[];
  /** The count of the imports that the walk cannot read, by file. Another count stops the walk. */
  readonly opaque: Readonly<Record<string, number>>;
  /** The files that a workflow or a string names and that no gate runs for its result. The walk leaves them out. It keeps them as `entries` and as imports. */
  readonly aside?: readonly RegExp[];
}

/** The inputs of a gate. */
export interface Inputs {
  /** The paths of the files, from the root of the repository, in sorted order. A path that ends with `/` is a folder. */
  readonly files: readonly string[];
  /** The npm packages that the walked files import, by the folder of the package that imports them. */
  readonly npm: ReadonlyMap<string, readonly string[]>;
}

/** The file of an entry of a package: a path, or a path for each condition. */
type Target = string | { readonly [condition: string]: Target | undefined };
type Names = Readonly<Record<string, string | undefined>>;

/** The part of a `package.json` that this module reads. pnpm checks the file at each install. */
interface Manifest {
  readonly name?: string;
  readonly type?: string;
  readonly main?: string;
  readonly exports?: Target;
  readonly imports?: unknown;
  readonly scripts?: Names;
  readonly dependencies?: Names;
  readonly devDependencies?: Names;
  readonly optionalDependencies?: Names;
}

/** This function gives a source text with no comments. It keeps each string, because a string can hold the marks of a comment. */
export function codeOf(source: string): string {
  return source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/.*$/gm, (_, text: string | undefined) => text ?? "");
}

const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\s)(?:[^"';]*?\sfrom\s+)?["']([^"'\n]+)["']/gm;
const TYPE_IMPORT = /^\s*(?:import|export)\s+type\s+[^"';]*?\sfrom\s+["'][^"'\n]+["']/gm;
const DYNAMIC_IMPORT = /(?<!typeof )\bimport\(\s*["']([^"'\n]+)["']\s*\)/g;

/** This function empties each string that holds a quote of the other kind, for example the text of a test file. It is not a path, and an import in it does not run. */
const bare = (code: string): string => code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, (text) => (/["']/.test(text.slice(1, -1)) ? '""' : text));

/** This function gives the targets of the imports of a source text at run time. */
export function importsOf(source: string): readonly string[] {
  const code = bare(codeOf(source));
  return [...code.matchAll(STATIC_IMPORT), ...code.matchAll(DYNAMIC_IMPORT)].map((match) => match[1] ?? "");
}

/** This function counts the forms of import in a source text that {@link importsOf} does not read. An import in a string counts too. */
export function opaqueImports(source: string): number {
  const code = codeOf(source);
  const inStrings = [...code.matchAll(DYNAMIC_IMPORT)].length - [...bare(code).matchAll(DYNAMIC_IMPORT)].length;
  const rest = code
    .replace(TYPE_IMPORT, "")
    .replace(STATIC_IMPORT, "")
    .replace(/\bimport\(\s*["'][^"'\n]+["']\s*\)/g, "");
  return inStrings + [...rest.matchAll(/^\s*import\b(?!\.meta|\s*:)|\bimport\(|\brequire(?:\.resolve)?\(|\bcreateRequire\(|\bimport\.meta\.resolve\(|\bnew Worker\(/gm)].length;
}

/** One package of the workspace: its folder in the repository (`.` is the root) and its manifest. */
interface Member {
  readonly folder: string;
  readonly manifest: Manifest;
}

/** This function gives the packages of the workspace. It reads the forms `folder` and `folder/*` of `pnpm-workspace.yaml`. */
export function membersOf(root: string): readonly Member[] {
  const lines = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8").split(/\r?\n/);
  const start = lines.indexOf("packages:");
  if (start === -1) throw new Error("pnpm-workspace.yaml has no list of packages.");
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^[^\s#-]/.test(line));
  const globs = rest.slice(0, end === -1 ? undefined : end).flatMap((line) => /^\s*-\s*["']?([^"'\s#]+)/.exec(line)?.[1] ?? []);
  const folders = globs.flatMap((glob) => {
    const [, parent] = /^([\w./-]+)\/\*$/.exec(glob) ?? [];
    if (parent !== undefined) return existsSync(join(root, parent)) ? readdirSync(join(root, parent)).map((name) => `${parent}/${name}`) : [];
    if (/[*!]/.test(glob)) throw new Error(`The walk does not read the form ${glob} of pnpm-workspace.yaml.`);
    return [glob];
  });
  return [...new Set([".", ...folders])].flatMap((folder) => {
    const file = join(root, folder, "package.json");
    return existsSync(file) ? [{ folder, manifest: JSON.parse(readFileSync(file, "utf8")) as Manifest }] : [];
  });
}

/** This function gives the texts in their order. */
function sorted(texts: Iterable<string>): string[] {
  const all = [...texts];
  all.sort();
  return all;
}

/** This function gives the folder of the package that holds a file: the longest one. */
function ownerOf(members: readonly Member[], file: string): string {
  return members.map(({ folder }) => folder).reduce((best, folder) => (file.startsWith(`${folder}/`) && folder.length > (best === "." ? 0 : best.length) ? folder : best), ".");
}

/** This function gives the npm packages that a manifest installs. */
function installsOf(members: readonly Member[], owner: string): ReadonlySet<string> {
  const manifest = members.find(({ folder }) => folder === owner)?.manifest;
  const names = Object.keys({ ...manifest?.dependencies, ...manifest?.devDependencies, ...manifest?.optionalDependencies });
  return new Set(names.filter((name) => !members.some((member) => member.manifest.name === name)));
}

const isFile = (root: string, path: string): boolean => !path.startsWith("..") && statSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true;

/** This function gives the file of a path in the repository, or undefined. A built file is its source, because git does not hold `dist`. */
function sourceOf(root: string, path: string): string | undefined {
  if (path.split("/").includes("node_modules")) return undefined;
  const source = path.replace(/(^|\/)dist\//, "$1src/");
  const typed = [".ts", ".tsx"].map((end) => source.replace(/\.js$/, () => end));
  const names = source === path ? [path, ...typed] : typed;
  return [...names, source.replace(/\.mjs$/, ".mts")].find((name) => (source === path || name !== path) && isFile(root, name));
}

/** This function gives the file of an import of a workspace package. It throws an error when the manifest does not name one. */
function entryOf(root: string, { folder, manifest }: Member, subpath: string): string {
  const { exports: exported, main } = manifest;
  let target = typeof exported === "object" ? exported[subpath] : subpath === "." ? (exported ?? main) : undefined;
  while (typeof target === "object") target = target["node"] ?? target["import"] ?? target["default"];
  const file = target === undefined ? undefined : sourceOf(root, posix.join(folder, target));
  if (file === undefined) throw new Error(`The package ${folder} has no file for ${subpath}.`);
  return file;
}

const isAside = ({ aside }: Pick<Table, "aside">, file: string): boolean => aside?.some((pattern) => pattern.test(file)) === true;

/** The result of a walk. */
export interface Closure {
  /** The files that the start files reach, as repository paths in sorted order. */
  readonly files: readonly string[];
  /** The npm packages that the files import, by the folder of the package that imports them. */
  readonly npm: ReadonlyMap<string, readonly string[]>;
}

/**
 * This function walks the imports from the start files.
 *
 * It throws an error for a file that does not exist, and for an import that a manifest does not name. It also throws one
 * for a count of unknown imports that the table does not give.
 */
export function closureOf(root: string, starts: readonly string[], table: Pick<Table, "opaque" | "aside"> = { opaque: {} }): Closure {
  const members = membersOf(root);
  const seen = new Set<string>();
  const npm = new Map<string, Set<string>>();
  const stack = [...starts];
  for (let file = stack.pop(); file !== undefined; file = stack.pop()) {
    if (seen.has(file)) continue;
    if (!isFile(root, file)) throw new Error(`The walk found no file ${file}.`);
    seen.add(file);
    if (!/\.(?:[cm]?[jt]s|tsx)$/.test(file)) continue;
    const source = readFileSync(join(root, file), "utf8");
    const count = opaqueImports(source);
    if (count !== (table.opaque[file] ?? 0)) throw new Error(`The file ${file} has ${String(count)} imports that the walk cannot read.`);
    const here = posix.dirname(file);
    const owner = ownerOf(members, file);
    const need = (name: string): unknown => npm.set(owner, (npm.get(owner) ?? new Set()).add(name));
    const installs = installsOf(members, owner);
    // A loader takes the name of its package from a string.
    for (const match of codeOf(source).matchAll(/["'`](@?[a-z][\w./-]*)["'`]/g)) if (installs.has(match[1] ?? "")) need(match[1] ?? "");
    for (const match of codeOf(source).matchAll(/["'`]((?:\.{1,2}\/)*[\w@-][\w@./-]*\.[a-z0-9]+)["'`]/g)) {
      const name = match[1] ?? "";
      const named = [here, owner, "."].map((from) => sourceOf(root, posix.join(from, name))).find((path) => path !== undefined);
      // The reader of the lock file finds the changes of the lock file.
      if (named !== undefined && named !== LOCK && !isAside(table, named)) stack.push(named);
    }
    for (const target of importsOf(source)) {
      if (target.startsWith("node:")) continue;
      if (target.startsWith(".")) {
        const path = posix.join(here, target);
        stack.push(sourceOf(root, path) ?? path);
        continue;
      }
      if (target.startsWith("#")) throw new Error(`The walk does not read the import ${target} of ${file}.`);
      const name = target.split("/").slice(0, target.startsWith("@") ? 2 : 1).join("/");
      const member = members.find(({ manifest }) => manifest.name === name);
      if (member === undefined) need(name);
      // The manifest gives the file of the import.
      else stack.push(entryOf(root, member, `.${target.slice(name.length)}`), posix.join(member.folder, "package.json"));
    }
  }
  return { files: sorted(seen), npm: new Map([...npm].map(([folder, names]) => [folder, sorted(names)])) };
}

/**
 * This function gives the programs that a workflow starts, as repository paths. It leaves out the comments and the descriptions.
 *
 * A program is a script file after a space or a quote. It is also a script file of the command `pnpm --filter <name> run`,
 * and then the manifest with that command is an input too. This function throws an error for a name that is not in the
 * repository.
 */
export function programsOf(root: string, text: string): readonly string[] {
  const code = text.replace(/^\s*(?:#|description:).*$/gm, "");
  const members = membersOf(root);
  const folders = [".", ...[...code.matchAll(/working-directory: ([\w./-]+)/g)].map((match) => match[1] ?? ".")];
  const scripts = (from: readonly string[], command: string): string[] =>
    [...command.matchAll(/(?<=^|[\s"'=(])((?:\.\/)?[\w-][\w./-]*\.(?:[cm]?ts|mjs|cjs|js))(?=$|[\s"');])/gm)].map((match) => {
      const file = from.map((folder) => posix.join(folder, match[1] ?? "")).find((path) => isFile(root, path));
      if (file === undefined) throw new Error(`The workflow starts ${match[1] ?? ""}, and the repository has no such file.`);
      return file;
    });
  const called = [...code.matchAll(/pnpm (?:--filter|-F) (\S+) (?:run )?([\w:-]+)/g)].flatMap(([, name = "", script = ""]) => {
    const member = members.find(({ manifest }) => manifest.name === name);
    const command = member?.manifest.scripts?.[script];
    if (member === undefined || command === undefined) throw new Error(`The workflow starts the script ${script} of ${name}, and no manifest has it.`);
    return [...scripts([member.folder], command), posix.join(member.folder, "package.json")];
  });
  return [...new Set([...scripts(folders, code), ...called])];
}

/** This function gives the inputs of a gate. It throws an error when the walk fails, or when the gate has no program. */
export function inputsOf(root: string, gate: Gate, table: Table): Inputs {
  const text = (file: string): string => readFileSync(join(root, file), "utf8");
  const actions = [...text(gate.workflow).matchAll(/uses: \.\/(\.github\/actions\/[\w-]+)/g)].map((match) => `${match[1] ?? ""}/action.yml`);
  const programs = [gate.workflow, ...actions].flatMap((file) => programsOf(root, text(file)));
  const starts = [...programs.filter((file) => !isAside(table, file)), ...(gate.entries ?? [])];
  if (starts.length === 0) throw new Error(`The gate ${gate.id} has no program.`);
  const { files, npm } = closureOf(root, starts, table);
  const walked = files.filter((file) => gate.within === undefined || gate.within.some((start) => file.startsWith(start)));
  const packages = new Map(npm);
  if (gate.tools !== undefined) packages.set(".", sorted(new Set([...(npm.get(".") ?? []), ...gate.tools])));
  return { files: sorted(new Set([...walked, ...(gate.files ?? []), ...actions, gate.workflow])), npm: gate.lock === false ? new Map() : packages };
}

/** The part of a lock file that this module reads. */
interface PnpmLock {
  readonly importers: ReadonlyMap<string, { readonly packages: readonly string[] }>;
}

/** The part of `@mark1russell7/package-id/lockfile` that this module uses. */
export interface LockReader {
  parsePnpmLock(text: string): PnpmLock;
  closureChange(before: PnpmLock, after: PnpmLock, roots: readonly string[]): { readonly settings: readonly string[]; readonly packages: readonly { readonly purl: string }[] };
}

/** This function cuts a lock file to the packages that a gate imports, thus another tool of a package is not in the closure. */
function cut(lock: PnpmLock, npm: Inputs["npm"]): PnpmLock {
  const importers = [...npm].map(([folder, names]) => {
    const importer = lock.importers.get(folder);
    if (importer === undefined) throw new Error(`The lock file has no entry for ${folder}.`);
    const packages = importer.packages.filter((key) => names.includes(key.slice(0, key.indexOf("@", 1))));
    if (packages.length !== names.length) throw new Error(`The lock file holds ${String(packages.length)} of the ${String(names.length)} packages of ${folder}.`);
    return [folder, { ...importer, packages, links: [], fingerprint: "" }] as const;
  });
  return { ...lock, importers: new Map(importers) };
}

/** This function gives the reason that a change of the lock file starts a gate, or undefined. The gate starts with no reader, and after an error of the reader. */
export function lockReason(reader: LockReader | undefined, before: string, after: string, npm: Inputs["npm"]): string | undefined {
  if (npm.size === 0) return undefined;
  if (reader === undefined) return `${LOCK}, with no reader of the lock file`;
  try {
    const { settings, packages } = reader.closureChange(cut(reader.parsePnpmLock(before), npm), cut(reader.parsePnpmLock(after), npm), [...npm.keys()]);
    const first = [...settings, ...packages.map(({ purl }) => purl)][0];
    return first === undefined ? undefined : `${first} in ${LOCK}`;
  } catch (error) {
    return `${LOCK}, because the reader failed: ${String(error)}`;
  }
}

/** This function gives the fields of a manifest that Node.js or a gate reads, as a text. */
function fieldsOf(text: string | undefined): string {
  if (text === undefined) return "";
  const { name, type, main, exports, imports, scripts } = JSON.parse(text) as Manifest;
  return JSON.stringify([name, type, main, exports, imports, scripts]);
}

/** This function tells if a manifest changes a field that Node.js or a gate reads. The lock file holds the dependencies, and a release changes only the version. */
export function manifestChanges(before: string | undefined, after: string | undefined): boolean {
  return fieldsOf(before) !== fieldsOf(after);
}

/** This function tells if a diff with no context changes only the pins of actions. Then each action has a new commit, and no action comes or goes. */
export function onlyPins(diff: string): boolean {
  const lines = diff.split("\n").filter((line) => /^[+-](?!--|\+\+)/.test(line));
  const pins = (sign: string): string[] => lines.filter((line) => line.startsWith(sign)).map((line) => /^.\s*(?:- )?uses: ([\w./-]+)@[0-9a-f]{40}(?: # .*)?$/.exec(line)?.[1] ?? "");
  const [before, after] = [sorted(pins("-")), sorted(pins("+"))];
  return before.length > 0 && !before.includes("") && before.join(" ") === after.join(" ");
}

/** This function gives the inputs of each gate, in the order of the gates. A gate whose walk fails gets the cause. */
export function inputsOfEach(root: string, table: Table): readonly (Inputs | string)[] {
  return table.gates.map((gate) => {
    try {
      return inputsOf(root, gate, table);
    } catch (error) {
      return `the walk failed: ${String(error)}`;
    }
  });
}

/** This function tells if a path is a file of the list, or a file in a folder of the list. */
const holds = (list: readonly string[], path: string): boolean => list.some((entry) => path === entry || (entry.endsWith("/") && path.startsWith(entry)));

/** This function gives the reason of each gate that a change starts. Each other gate gets undefined. The inputs are the result of {@link inputsOfEach}. */
export function planOf(table: Table, inputs: readonly (Inputs | string)[], changed: readonly string[], lock: (npm: Inputs["npm"]) => string | undefined): ReadonlyMap<string, string | undefined> {
  const read = (path: string): boolean => inputs.some((found) => typeof found !== "string" && holds(found.files, path));
  const every = changed.find((path) => table.plan.includes(path)) ?? changed.find((path) => !read(path) && !table.known.some((known) => known.test(path)));
  return new Map(
    table.gates.map(({ id }, at) => {
      const found = inputs[at];
      if (found === undefined || typeof found === "string") return [id, found ?? "the gate has no inputs"];
      if (every !== undefined) return [id, `${every} (each gate)`];
      return [id, changed.find((path) => holds(found.files, path)) ?? (changed.includes(LOCK) ? lock(found.npm) : undefined)];
    }),
  );
}

/** A call of `git` with its arguments. It gives the text of the answer. */
export type Git = (...args: readonly string[]) => string;

/** This function gives a file at a commit, or undefined when the commit does not have it. */
function showOf(git: Git, commit: string, file: string): string | undefined {
  try {
    return git("show", `${commit}:${file}`);
  } catch {
    return undefined;
  }
}

/** This function gives the changed paths that can start a gate. It leaves out a caller of the gates with only new pins, and a manifest that gives the same files. */
export function changedPaths(git: Git, table: Table, base: string, head: string): readonly string[] {
  return git("diff", "--name-only", "--no-renames", base, head)
    .split("\n")
    .filter((path) => path !== "")
    // The jobs of the caller use its pins in this run, thus a new pin needs no gate.
    .filter((path) => !(table.plan.includes(path) && path.endsWith(".yml") && onlyPins(git("diff", "--unified=0", base, head, "--", path))))
    .filter((path) => posix.basename(path) !== "package.json" || manifestChanges(showOf(git, base, path), showOf(git, head, path)));
}

/** This function gives the plan between two commits. The files of `root` are the files of the head. */
export function planBetween(git: Git, root: string, table: Table, base: string, head: string, reader: LockReader | undefined): ReadonlyMap<string, string | undefined> {
  return planOf(table, inputsOfEach(root, table), changedPaths(git, table, base, head), (npm) => lockReason(reader, git("show", `${base}:${LOCK}`), git("show", `${head}:${LOCK}`), npm));
}

/** This function gives a plan as a table in Markdown. */
export function planTable(plan: ReadonlyMap<string, string | undefined>): string {
  return ["| Gate | Starts | Reason |", "| --- | --- | --- |", ...[...plan].map(([id, reason]) => `| ${id} | ${reason === undefined ? "no" : "yes"} | ${reason ?? "No input changed."} |`)].join("\n");
}
