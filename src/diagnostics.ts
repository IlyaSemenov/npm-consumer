import { relative, resolve } from "node:path"

import type { InstalledPackage } from "./dependencies"
import { isWithin } from "./files"

/** Returns the name of the package that contains `file` by the innermost `node_modules` of its path. */
function getPackageName(file: string): string | undefined {
  const segments = file.split(/[\\/]/)
  const index = segments.lastIndexOf("node_modules")
  if (index === -1) return undefined
  const [scope, name] = segments.slice(index + 1)
  return scope?.startsWith("@") ? `${scope}/${name}` : scope
}

/** Tells whether `file` belongs to a linked package itself rather than to a dependency nested in it. */
function belongsTo(file: string, { directory }: InstalledPackage): boolean {
  return (
    isWithin(file, directory) && !relative(directory, file).split(/[\\/]/).includes("node_modules")
  )
}

/**
 * Splits the output of `tsc --pretty false` into the errors in the files of `ignored` packages and the rest.
 *
 * An error belongs to the file that the compiler reports it in, never to a file that its message mentions: a message about a type that a declaration cannot name mentions the package of the type.
 * The rest includes every line that is not recognized as an error in a file.
 */
export function splitDiagnostics(
  output: string,
  options: { cwd: string; ignored: readonly string[]; linked: readonly InstalledPackage[] },
): { ignored: string[]; rest: string[] } {
  const { cwd, ignored, linked } = options
  const ignoredLinks = linked.filter(({ name }) => ignored.includes(name))
  const result = { ignored: [] as string[], rest: [] as string[] }
  // The other lines of an error are indented.
  for (const diagnostic of output.trimEnd().split(/\r?\n(?=\S)/)) {
    if (diagnostic.trim() === "") continue
    const path = /^(.+?)\(\d+,\d+\): error TS\d+: /.exec(diagnostic)?.[1]
    const file = path === undefined ? undefined : resolve(cwd, path)
    const packageName = file === undefined ? undefined : getPackageName(file)
    const isIgnored =
      file !== undefined &&
      ((packageName !== undefined && ignored.includes(packageName)) ||
        ignoredLinks.some(linkedPackage => belongsTo(file, linkedPackage)))
    result[isIgnored ? "ignored" : "rest"].push(diagnostic)
  }
  return result
}
