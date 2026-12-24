import { expect, test } from "bun:test"

import { completeAll, isWithin } from "./files"

test.each([
  ["/a/b", true],
  ["/a/b/c", true],
  ["/a/b/..c", true],
  ["/a", false],
  ["/a/bc", false],
])("isWithin tells whether %p is in /a/b: %p", (path, expected) => {
  expect(isWithin(path, "/a/b")).toBe(expected)
})

test("completeAll waits for the other operations before it throws the first error", async () => {
  let completed = false
  const slow = Bun.sleep(50).then(() => {
    completed = true
  })
  await expect(completeAll([Promise.reject(new Error("failed")), slow])).rejects.toThrow("failed")
  expect(completed).toBe(true)
})
