export type TomlValue = string | number | TomlValue[] | { [key: string]: TomlValue }
export function tomlLiteral(value: TomlValue): string {
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(tomlLiteral).join(', ') + ']'
  return '{ ' + Object.entries(value).map(([k, v]) => JSON.stringify(k) + ' = ' + tomlLiteral(v)).join(', ') + ' }'
}
