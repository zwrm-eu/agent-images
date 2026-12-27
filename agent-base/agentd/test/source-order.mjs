import assert from 'node:assert/strict'

// inOrder asserts that each of needles is in src, and that they first occur
// there in this order.
export function inOrder(src, needles, message) {
  const at = needles.map((needle) => {
    const i = src.indexOf(needle)
    assert.ok(i !== -1, `the source no longer has: ${needle}`)
    return i
  })
  for (let i = 1; i < at.length; i++) assert.ok(at[i - 1] < at[i], message)
}
