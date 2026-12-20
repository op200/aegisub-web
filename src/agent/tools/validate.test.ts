import { describe, expect, it } from 'vitest'

import { validateToolArgs } from './validate'

describe('validateToolArgs', () => {
  const schema = {
    type: 'object',
    required: ['action'],
    properties: {
      action: { type: 'string', enum: ['get', 'set'] },
      count: { type: 'integer' },
      ratio: { type: 'number' },
      flag: { type: 'boolean' },
      either: { type: ['string', 'integer'] },
      items: {
        type: 'array',
        items: {
          type: 'object',
          required: ['name'],
          properties: { name: { type: 'string' } },
        },
      },
    },
  }

  it('accepts valid arguments', () => {
    expect(validateToolArgs(schema, { action: 'get' }).ok).toBe(true)
    expect(
      validateToolArgs(schema, {
        action: 'set',
        count: 2,
        ratio: 1.5,
        flag: true,
        either: 3,
        items: [{ name: 'a' }],
      }).ok,
    ).toBe(true)
  })

  it('reports missing required keys, wrong types and enum violations', () => {
    const missing = validateToolArgs(schema, {})
    expect(missing.ok).toBe(false)
    expect(missing.errors).toContain('args.action: required')

    const wrong = validateToolArgs(schema, {
      action: 'remove',
      count: 1.5,
      items: [{ name: 3 }],
    })
    expect(wrong.ok).toBe(false)
    expect(wrong.errors.some((line) => line.includes('args.action: must be one of'))).toBe(true)
    expect(wrong.errors).toContain('args.count: expected integer')
    expect(wrong.errors).toContain('args.items[0].name: expected string')

    const notObject = validateToolArgs(schema, [])
    expect(notObject.ok).toBe(false)
    expect(notObject.errors).toContain('args: expected object')
  })
})
