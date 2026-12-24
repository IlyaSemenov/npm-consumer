import { existsSync } from "node:fs"
import { cp, mkdir, realpath, stat, writeFile } from "node:fs/promises"
import { delimiter, dirname, join, resolve } from "node:path"

import {
  expectFittingVersions,
  findInstalled,
  fitsSpecifier,
  getDeclaredDependencies,
  getInstalledSpecifier,
  type InstalledPackage,
  link,
  resolveInstalled,
} from "./dependencies"
import { completeAll, copyDirectory, isWithin } from "./files"
import { extract, type PackedPackage, packInto, readManifest, type Tarball, toPath } from "./pack"
import { runCommand, type RunOptions, type RunResult } from "./run"
import { createTemporaryDirectory, removeTemporaryDirectory } from "./temporary"
import {
  checkDeclarations,
  type CheckDeclarationsOptions,
  checkTypes,
  type CheckTypesOptions,
  runTsc,
  type TscOptions,
  type TypeScriptContext,
} from "./typescript"

/** Options of {@link createConsumer}. */
export interface ConsumerOptions {
  /** Directory with the files of the consumer, without `node_modules`; its `package.json` is optional. */
  fixtures: string | URL
  /**
   * Package under test: its directory, already built, or the result of {@link pack}; the current directory by default.
   *
   * With `false`, npm-consumer packs nothing and adds no package under test.
   */
  package?: string | URL | PackedPackage | false
  /**
   * Packages that the fixtures use besides the package under test, at the versions that your repository has installed.
   *
   * An object maps the names in the consumer to the names in your repository, such as `{ "vue-router": "vue-router-4" }`.
   * The required peer dependencies of the package under test need no listing; an optional peer dependency does.
   * Without `install`, the fixtures can import a regular dependency of the package under test only when it is listed.
   */
  dependencies?: readonly string[] | Readonly<Record<string, string>>
  /**
   * Directories of the consumer whose modules import a separate copy of the package under test, such as `["shared"]`; the other modules import the main one.
   *
   * Each directory gets a copy of its own, which shares the linked dependencies of the main one.
   * An object maps each directory to another version: to an alias that your repository has installed, or to a result of {@link pack}.
   * For example, `{ shared: "my-package-1" }` uses the version that `npm install my-package-1@npm:my-package@1` installs.
   * A copy of another version has regular and optional dependencies of its own, and those that `dependencies` lists replace the linked ones whose ranges they fit.
   * It shares the peer dependencies that the consumer has, and their versions must fit its ranges.
   *
   * The directories must exist after `prepare`.
   * The option needs a package under test, and cannot be combined with `install`.
   */
  copies?: readonly string[] | Readonly<Record<string, string | PackedPackage>>
  /**
   * Command that installs the packages of the consumer, such as `["npm", "install"]`.
   *
   * Without it, the consumer links the packages that your repository has installed, which is faster and needs no network.
   * Their versions must fit the ranges that the package under test declares, but the ranges of its dependencies and the layout of `node_modules` are not checked.
   */
  install?: readonly string[]
  /** Changes the files of the consumer before its packages are installed; receives its directory. */
  prepare?: (dir: string) => void | Promise<void>
}

/** Options of {@link Consumer.run}. */
export interface ConsumerRunOptions extends RunOptions {
  /** Working directory relative to the consumer; its root by default. */
  cwd?: string
}

/** Temporary project that uses the package under test as its users do. Its methods can run at the same time. */
export interface Consumer extends AsyncDisposable {
  /** Directory of the consumer. */
  readonly dir: string
  /**
   * Runs a command in the consumer.
   *
   * It adds `node_modules/.bin` of the consumer to the start of the inherited `PATH`; `PATH` of `env` replaces both.
   */
  run(command: string, args?: readonly string[], options?: ConsumerRunOptions): Promise<RunResult>
  /** Type-checks the modules of the consumer. */
  checkTypes(options?: CheckTypesOptions): Promise<void>
  /**
   * Emits the declarations of the modules of the consumer, and type-checks them together with the modules that use them.
   *
   * It fails when a declaration cannot name a type of the package under test, or uses an installation-specific path to name it.
   */
  checkDeclarations(options?: CheckDeclarationsOptions): Promise<void>
  /** Runs the TypeScript compiler on a configuration of the consumer. */
  tsc(options?: TscOptions): Promise<RunResult>
  /** Kills the running commands and removes the consumer. */
  dispose(): Promise<void>
}

/** Time limit of the installation, in milliseconds. */
const installTimeout = 300_000

/**
 * Creates a temporary consumer project from fixtures, and installs the packed package under test in it.
 *
 * Call `dispose()` after use, or declare the consumer with `await using`.
 */
export async function createConsumer(options: ConsumerOptions): Promise<Consumer> {
  const { dependencies = [], install, prepare } = options
  const copySources = getCopySources(options.copies)
  if (copySources.size > 0) {
    if (options.package === false) {
      throw new TypeError("`copies` needs a package under test, but `package` is `false`.")
    }
    if (install) throw new TypeError("`copies` cannot be combined with `install`.")
  }
  const fixtures = toPath(options.fixtures)
  const requested = Array.isArray(dependencies)
    ? Object.fromEntries((dependencies as readonly string[]).map(name => [name, name]))
    : (dependencies as Readonly<Record<string, string>>)

  const root = await createTemporaryDirectory()
  // The copies of the package are beside this directory, where they cannot import the packages in its `node_modules`.
  const main = join(root, "main")
  const dir = join(main, "consumer")
  const controller = new AbortController()
  const { signal } = controller
  try {
    const tarball = await getTarball(options.package, join(root, "package"), signal)
    if (tarball && Object.hasOwn(requested, tarball.manifest.name)) {
      throw new TypeError(
        `The dependencies must not list ${tarball.manifest.name}, the package under test.`,
      )
    }
    const repository = [fixtures, tarball?.directory ?? process.cwd()]

    await copyDirectory(fixtures, dir)
    const own: InstalledPackage[] = await Promise.all(
      Object.entries(requested).map(async ([name, source]) => ({
        name,
        directory: await resolveInstalled(source, repository),
      })),
    )
    await writeManifest(dir, install ? { tarball, own } : undefined)
    await prepare?.(dir)

    let linked: InstalledPackage[] = []
    if (install) {
      await runCommand(install, { cwd: dir, timeout: installTimeout, signal })
    } else {
      const copies = tarball ? await resolveCopies(copySources, { dir, tarball, repository }) : []
      linked = await linkPackages({ root, main, dir, tarball, own, copies })
    }
    return createHandle({ root, dir, controller }, tarball, repository, linked)
  } catch (error) {
    await removeTemporaryDirectory(root)
    throw error
  }
}

/** Returns the tarball of the package under test, packing it into `target` when needed. */
async function getTarball(
  source: ConsumerOptions["package"] = ".",
  target: string,
  signal: AbortSignal,
): Promise<Tarball | undefined> {
  if (source === false) return undefined
  if (typeof source === "string" || source instanceof URL) {
    return packInto(toPath(source), target, signal)
  }
  return source
}

/** Writes the manifest of the consumer over the one of its fixtures; `installed` are the packages for a package manager to install. */
async function writeManifest(
  dir: string,
  installed: { tarball: Tarball | undefined; own: InstalledPackage[] } | undefined,
) {
  const fixture: Record<string, unknown> = existsSync(join(dir, "package.json"))
    ? await readManifest(dir)
    : {}
  const manifest = { private: true, type: "module", ...fixture }
  if (installed) {
    const { tarball, own } = installed
    const dependencies = { ...(fixture.dependencies as Record<string, string> | undefined) }
    if (tarball) {
      // The consumer installs the peer dependencies itself, as the users of the package under test do; the package manager resolves the regular ones.
      for (const name of getDeclaredDependencies(tarball.manifest).peers) {
        if (name in dependencies || own.some(item => item.name === name)) continue
        const directory = await resolveInstalled(name, [tarball.directory])
        dependencies[name] = await getInstalledSpecifier({ name, directory })
      }
    }
    for (const item of own) dependencies[item.name] = await getInstalledSpecifier(item)
    if (tarball) dependencies[tarball.manifest.name] = `file:${tarball.path}`
    Object.assign(manifest, { dependencies })
  }
  await writeFile(join(dir, "package.json"), JSON.stringify(manifest, null, 2))
}

/** Where the package of a copy comes from: its name in the user's repository, a packed package, or `undefined` for the package under test. */
type CopySource = string | PackedPackage | undefined

/** Files and manifest of a version of the package under test. */
interface PackageVersion extends Omit<Tarball, "path"> {
  /** Path of the tarball; without it, the files are the installed ones in `directory`. */
  path?: string
}

/** Copy of the package under test, possibly of another version, for the modules of a directory. */
interface PackageCopy {
  /** Real path of the directory of the consumer. */
  directory: string
  version: PackageVersion
}

/** Returns the sources of the copies by the directories that the user passed. */
function getCopySources(copies: ConsumerOptions["copies"] = []): Map<string, CopySource> {
  return new Map<string, CopySource>(
    Array.isArray(copies)
      ? (copies as readonly string[]).map(path => [path, undefined])
      : Object.entries(copies as Readonly<Record<string, string | PackedPackage>>),
  )
}

/** Checks the directories of the copies, and finds the versions of the package under test for them. */
async function resolveCopies(
  sources: ReadonlyMap<string, CopySource>,
  { dir, tarball, repository }: { dir: string; tarball: Tarball; repository: string[] },
): Promise<PackageCopy[]> {
  const { name } = tarball.manifest
  const copies: PackageCopy[] = []
  for (const [directory, source = tarball] of await resolveCopyDirectories(dir, sources, name)) {
    const version = typeof source === "string" ? await findVersion(source, repository) : source
    if (version.manifest.name !== name) {
      throw new TypeError(
        `\`copies\` must list versions of ${name}, the package under test, not ${version.manifest.name}.`,
      )
    }
    copies.push({ directory, version })
  }
  return copies
}

/** Returns the version of a package that the user's repository has installed under `alias`. */
async function findVersion(alias: string, repository: string[]): Promise<PackageVersion> {
  const directory = await resolveInstalled(alias, repository)
  return { directory, manifest: await readManifest(directory) }
}

/**
 * Returns the sources of the copies, keyed by the distinct real paths of their directories in the consumer in `dir`.
 *
 * It rejects directories that are missing or outside of the consumer, and those where a symbolic link would redirect package `name` to another place.
 * It must run before the packages are linked: a directory reached through a link to the user's repository would get the copy there.
 */
async function resolveCopyDirectories(
  dir: string,
  sources: ReadonlyMap<string, CopySource>,
  name: string,
): Promise<Map<string, CopySource>> {
  const directories = new Map<string, CopySource>()
  for (const [path, source] of sources) {
    const location = resolve(dir, path)
    const exists = existsSync(location)
    // `prepare` can create symbolic links that lead out of the consumer.
    const directory = exists ? await realpath(location) : location
    if (directory === dir || !isWithin(directory, dir)) {
      throw new TypeError(`\`copies\` must list subdirectories of the consumer, not "${path}".`)
    }
    if (!exists || !(await stat(directory)).isDirectory()) {
      throw new Error(`The consumer has no directory "${path}", which \`copies\` lists.`)
    }
    const modules = join(directory, "node_modules")
    // A symbolic link would redirect the copy into another directory, such as one of the user's repository.
    // For a scoped package, the second path is the directory of the scope.
    for (const parent of [modules, dirname(join(modules, name))]) {
      if (existsSync(parent) && (await realpath(parent)) !== parent) {
        throw new Error(
          `The directory "${path}", which \`copies\` lists, must not have a symbolic link at ${parent}.`,
        )
      }
    }
    if (directories.has(directory) && directories.get(directory) !== source) {
      throw new TypeError(`\`copies\` lists different sources for the directory "${path}".`)
    }
    directories.set(directory, source)
  }
  return directories
}

/** Returns the installed regular and optional dependencies of a package in `from`, without the optional ones that are missing. */
async function resolveInnerDependencies(
  { regular, optional }: { regular: string[]; optional: string[] },
  from: string,
): Promise<InstalledPackage[]> {
  const inner: InstalledPackage[] = []
  for (const name of regular) {
    inner.push({ name, directory: await resolveInstalled(name, [from]) })
  }
  for (const name of optional) {
    const directory = await findInstalled(name, [from])
    if (directory !== undefined) inner.push({ name, directory })
  }
  return inner
}

/**
 * Returns the packages to link for a copy: `inner` ones for its own `node_modules`, and `peers` for the one that contains the copy.
 *
 * A regular or an optional dependency comes from `own`, the packages that the user listed, if it fits there.
 * Otherwise, it is the one installed for the version.
 *
 * A peer dependency comes from `own` or `shared`, the packages that the consumer has, and must fit.
 * If the consumer lacks it, a required one is the one installed for the version, and an optional one is left out.
 */
async function resolveCopyDependencies(
  { manifest, directory }: PackageVersion,
  { own, shared }: { own: readonly InstalledPackage[]; shared: readonly InstalledPackage[] },
): Promise<{ inner: InstalledPackage[]; peers: InstalledPackage[] }> {
  const { regular, optional, peers, optionalPeers, specifiers } = getDeclaredDependencies(manifest)

  const fitting: InstalledPackage[] = []
  for (const name of [...regular, ...optional]) {
    const item = own.find(item => item.name === name)
    if (!item) continue
    const { version } = await readManifest(item.directory)
    if (fitsSpecifier(version, specifiers.get(name)!)) fitting.push(item)
  }
  const isMissing = (name: string) => !fitting.some(item => item.name === name)
  const inner = [
    ...fitting,
    ...(await resolveInnerDependencies(
      { regular: regular.filter(isMissing), optional: optional.filter(isMissing) },
      directory,
    )),
  ]

  const findAvailable = (name: string) => [...own, ...shared].find(item => item.name === name)
  const beside = [...peers, ...optionalPeers].flatMap(name => findAvailable(name) ?? [])
  for (const name of peers.filter(name => !findAvailable(name))) {
    beside.push({ name, directory: await resolveInstalled(name, [directory]) })
  }
  await expectFittingVersions(`${manifest.name}@${manifest.version}`, specifiers, [
    ...inner,
    ...beside,
  ])
  return { inner, peers: beside }
}

/** Puts the files of a package into `node_modules` of `parent`, and links its `inner` dependencies inside of it. */
async function placePackage(
  { manifest: { name }, directory, path }: PackageVersion,
  inner: InstalledPackage[],
  parent: string,
): Promise<InstalledPackage> {
  const target = join(parent, "node_modules", name)
  await mkdir(target, { recursive: true })
  if (path === undefined) {
    // `inner` has the dependencies that are installed inside of the package.
    const modules = join(directory, "node_modules")
    await cp(directory, target, {
      recursive: true,
      dereference: true,
      filter: source => source !== modules,
    })
  } else {
    await extract(path, target)
  }
  // The tarball can contain bundled dependencies, which take precedence.
  const missing = inner.filter(item => !existsSync(join(target, "node_modules", item.name)))
  await completeAll(missing.map(item => link(item, target)))
  return { name, directory: target }
}

/**
 * Extracts the package under test, and links the packages of the repository.
 *
 * contributing/decisions/consumers/linked-dependencies-by-default.md weighs installing them.
 * The package is in `node_modules` of `main`, above the project, whose own dependencies the package cannot import.
 * Beside the package are its required peer dependencies and those of its dependencies that `own` lists, for the project to import them too.
 * Its other regular and optional dependencies are in its own `node_modules`, where the project cannot import them.
 *
 * Each additional copy is in a directory of its own under `root`, outside of `main`, and linked into its directory of the project.
 * Node.js and Bun resolve imports from real paths, so a copy can import only the packages linked for it.
 */
async function linkPackages(options: {
  root: string
  main: string
  dir: string
  tarball: Tarball | undefined
  own: InstalledPackage[]
  copies: PackageCopy[]
}): Promise<InstalledPackage[]> {
  const { root, main, dir, tarball, own, copies } = options
  /** Peer dependencies, which the package shares with the project. */
  const shared: InstalledPackage[] = []
  /** Dependencies of the package alone. */
  let inner: InstalledPackage[] = []
  let declared: ReturnType<typeof getDeclaredDependencies> | undefined
  if (tarball) {
    const { manifest } = tarball
    declared = getDeclaredDependencies(manifest)
    const isInherited = (name: string) => !own.some(item => item.name === name)
    inner = await resolveInnerDependencies(
      {
        regular: declared.regular.filter(isInherited),
        optional: declared.optional.filter(isInherited),
      },
      tarball.directory,
    )
    for (const name of declared.peers.filter(isInherited)) {
      shared.push({ name, directory: await resolveInstalled(name, [tarball.directory]) })
    }
    await expectFittingVersions(
      manifest.name,
      declared.specifiers,
      [...inner, ...shared, ...own],
      // `install` cannot be combined with copies.
      copies.length === 0
        ? "To test an unsupported peer dependency, pass an install command that accepts it."
        : undefined,
    )
    const resolved = await Promise.all(
      copies.map(async ({ directory, version }) => ({
        directory,
        version,
        ...(await resolveCopyDependencies(version, { own, shared })),
      })),
    )
    await completeAll([
      placePackage(tarball, inner, main),
      ...resolved.map(async (copy, index) => {
        const parent = join(root, "copies", String(index + 1))
        const placed = await placePackage(copy.version, copy.inner, parent)
        await completeAll(copy.peers.map(item => link(item, parent)))
        await link(placed, copy.directory)
      }),
    ])
  }
  await completeAll([
    ...shared.map(item => link(item, main)),
    ...own.map(item => link(item, declared?.specifiers.has(item.name) ? main : dir)),
  ])
  return [...inner, ...shared, ...own]
}

/** Returns `node_modules/.bin` of the consumer in `dir` followed by the inherited `PATH`. */
function getExecutableSearchPath(dir: string): string {
  const { PATH } = process.env
  const executables = join(dir, "node_modules/.bin")
  // An empty entry would mean the working directory.
  return PATH ? `${executables}${delimiter}${PATH}` : executables
}

/** Returns the handle of a consumer that is ready; contributing/decisions/consumers/disposable-consumers.md weighs passing it to a callback. */
function createHandle(
  { root, dir, controller }: { root: string; dir: string; controller: AbortController },
  tarball: Tarball | undefined,
  repository: string[],
  linked: InstalledPackage[],
): Consumer {
  const { signal } = controller
  /** Operations in progress, which must stop before the consumer is removed. */
  const active = new Set<Promise<unknown>>()
  let disposal: Promise<void> | undefined

  async function track<T>(operation: () => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    const promise = operation()
    active.add(promise)
    try {
      return await promise
    } finally {
      active.delete(promise)
    }
  }

  function dispose(): Promise<void> {
    disposal ??= (async () => {
      controller.abort(new Error("The consumer is disposed."))
      await Promise.allSettled(active)
      await removeTemporaryDirectory(root)
    })()
    return disposal
  }

  const context: TypeScriptContext = {
    dir,
    packageName: tarball?.manifest.name,
    repository,
    linked,
    run: (command, options) => runCommand(command, { ...options, signal }),
  }

  return {
    dir,
    run: (command, args = [], { cwd = ".", env, ...options } = {}) =>
      track(() =>
        runCommand([command, ...args], {
          ...options,
          env: { PATH: getExecutableSearchPath(dir), ...env },
          cwd: resolve(dir, cwd),
          signal,
        }),
      ),
    checkTypes: options => track(() => checkTypes(context, options)),
    checkDeclarations: options => track(() => checkDeclarations(context, options)),
    tsc: options => track(() => runTsc(context, options)),
    dispose,
    [Symbol.asyncDispose]: dispose,
  }
}
