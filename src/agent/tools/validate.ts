/** 轻量 JSON Schema 参数校验（仅覆盖工具 schema 用到的子集，错误信息可直接回填模型） */

interface SchemaLike {
  type?: string | string[]
  properties?: Record<string, SchemaLike>
  additionalProperties?: boolean
  required?: string[]
  items?: SchemaLike
  enum?: unknown[]
  minimum?: number
  maximum?: number
}

function typeMatches(value: unknown, expected: string): boolean {
  if (expected === 'null') return value === null
  if (expected === 'array') return Array.isArray(value)
  if (expected === 'object')
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value)
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (expected === 'string') return typeof value === 'string'
  if (expected === 'boolean') return typeof value === 'boolean'
  return true
}

function validateNode(schema: SchemaLike, value: unknown, path: string, errors: string[]): void {
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some((type) => typeMatches(value, type))) {
      errors.push(`${path}: expected ${types.join(' | ')}`)
      return
    }
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(
      `${path}: must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(', ')}`,
    )
    return
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: minimum ${schema.minimum}`)
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: maximum ${schema.maximum}`)
    }
  }
  if (
    schema.type === 'object' ||
    (schema.properties && typeof value === 'object' && value !== null)
  ) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return
    const record = value as Record<string, unknown>
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(schema.properties ?? {}, key)) {
          errors.push(`${path}.${key}: unknown property`)
        }
      }
    }
    for (const key of schema.required ?? []) {
      if (!(key in record) || record[key] === undefined) {
        errors.push(`${path}.${key}: required`)
      }
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (record[key] !== undefined) validateNode(child, record[key], `${path}.${key}`, errors)
    }
  }
  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    value.forEach((item, index) =>
      validateNode(schema.items as SchemaLike, item, `${path}[${index}]`, errors),
    )
  }
}

export function validateToolArgs(
  schema: Record<string, unknown>,
  args: unknown,
): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  validateNode(schema as SchemaLike, args, 'args', errors)
  return { ok: errors.length === 0, errors }
}
