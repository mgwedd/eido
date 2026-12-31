/** What is worked out once for each of these, for as long as somebody holds it. */
export function once<Of extends object, Value>(
  read: (of: Of) => Value
): (of: Of) => Value {
  const held = new WeakMap<Of, Value>()
  return (of) => {
    const known = held.get(of)
    if (known !== undefined) return known
    const value = read(of)
    held.set(of, value)
    return value
  }
}
