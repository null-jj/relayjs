const stacks = new WeakMap()

// Node after hooks run in registration order; resources unwind in reverse.
export function deferCleanup(t, cleanup) {
  let stack = stacks.get(t)
  if (!stack) {
    stack = []
    stacks.set(t, stack)
    t.after(async () => {
      const errors = []
      while (stack.length) {
        try {
          await stack.pop()()
        } catch (error) {
          errors.push(error)
        }
      }
      stacks.delete(t)
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) throw new AggregateError(errors, 'Test resource cleanup failed')
    })
  }
  stack.push(cleanup)
}
