// DSH snapshots tool values before rendering. Omit absent object properties only,
// leaving null, zero, false and invalid values intact for the runtime schema checks.
export function definedFields<T extends object>(fields: T) {
  const result = { ...fields }
  for (const key in result) {
    if (result[key] === undefined) delete result[key]
  }
  return result
}
