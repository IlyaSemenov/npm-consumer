import { expect, test } from "bun:test"

import { completeAll } from "./files"

test("completeAll waits for the other operations before it throws the first error", async () => {
  let completed = false
  const slow = Bun.sleep(50).then(() => {
    completed = true
  })
  await expect(completeAll([Promise.reject(new Error("failed")), slow])).rejects.toThrow("failed")
  expect(completed).toBe(true)
})
