import { readdir, readFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve } from "node:path"

/** Throws if declarations contain non-portable file references: an absolute path, a path into `node_modules`, or a path out of the declarations. */
export async function expectPortableDeclarations(declarations: string) {
  const files = (await readdir(declarations, { recursive: true })).filter(file =>
    /\.d\.[cm]?ts$/.test(file),
  )
  if (files.length === 0) throw new Error("TypeScript has emitted no declarations.")
  const problems: string[] = []
  for (const file of files) {
    const path = join(declarations, file)
    for (const specifier of findSpecifiers(await readFile(path, "utf8"))) {
      if (!isPortable(specifier, dirname(path), declarations)) {
        problems.push(`${file}: ${specifier}`)
      }
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `The emitted declarations contain non-portable file references:\n${[...new Set(problems)].join("\n")}`,
    )
  }
}

/** Returns the modules and the files that a declaration refers to, without the strings and the comments that only look like references. */
function findSpecifiers(code: string): string[] {
  const specifiers: string[] = []
  // Matches whole comments and strings, so that nothing inside of them starts a match.
  const tokens =
    /^\/\/\/\s*<reference\s+path\s*=\s*(["'])(?<path>.*?)\1|\/\/.*|\/\*[^]*?\*\/|(?<keyword>\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)?(?:"(?<double>(?:[^"\\\n]|\\.)*)"|'(?<single>(?:[^'\\\n]|\\.)*)'|`(?<template>(?:[^`\\]|\\.)*)`)/gm
  for (const { groups } of code.matchAll(tokens)) {
    const { path, keyword, double, single, template } = groups!
    // A template type can refer to modules in its expressions, `${…}`.
    for (const part of template?.split("${").slice(1) ?? []) {
      specifiers.push(...findSpecifiers(part.slice(0, part.lastIndexOf("}"))))
    }
    const specifier = path ?? (keyword === undefined ? undefined : (double ?? single))
    if (specifier !== undefined) specifiers.push(specifier)
  }
  return specifiers
}

/** Tells whether `specifier` of a declaration in `directory` means the same in another installation. */
function isPortable(specifier: string, directory: string, declarations: string): boolean {
  if (isAbsolute(specifier) || /(?:^|[\\/])node_modules[\\/]/.test(specifier)) return false
  return (
    !/^\.\.?(?:\/|$)/.test(specifier) ||
    !/^\.\.(?:[\\/]|$)/.test(relative(declarations, resolve(directory, specifier)))
  )
}
