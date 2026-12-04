import { acceptsSchemaVersion } from '../../src/pin-schema.js'

describe('acceptsSchemaVersion', () => {
  test.each([
    [{ enum: [1, 2] }, 2, true],
    [{ enum: [1, 2] }, 1, true],
    [{ enum: [1, 2] }, 3, false],
    [{ const: 1 }, 1, true],
    [{ const: 1 }, 2, false],
    [{ const: 2 }, 2, true],
    [{ type: 'integer', minimum: 1, maximum: 2 }, 2, true],
    [{ type: 'integer', minimum: 1, maximum: 2 }, 3, false],
    [{ type: 'integer', minimum: 1, maximum: 2 }, 0, false],
    [{ type: 'integer', exclusiveMinimum: 1 }, 2, true],
    [{ type: 'integer', exclusiveMinimum: 1 }, 1, false],
    [{ type: 'integer', exclusiveMaximum: 3 }, 2, true],
    [{ type: 'integer', exclusiveMaximum: 3 }, 3, false],
    [{ type: 'number', minimum: 2 }, 2, true],
    [{ description: 'one or two', enum: [1, 2] }, 2, true]
  ])('reads %j for version %d as %s', (rule, version, expected) => {
    expect(acceptsSchemaVersion(rule, version)).toBe(expected)
  })

  test.each([
    ['a type that is not a number', { type: 'string' }],
    [
      'a keyword it does not read, so it accepts nothing',
      { oneOf: [{ const: 2 }] }
    ],
    ['an enum that is not a list', { enum: 2 }],
    ['a pattern', { pattern: '^2$' }],
    ['a rule that is not an object', 2],
    ['no rule', undefined],
    ['null', null],
    ['an array', [2]]
  ])('refuses %s', (_name, rule) => {
    expect(acceptsSchemaVersion(rule, 2)).toBe(false)
  })

  test('refuses a version that is not a whole number', () => {
    expect(acceptsSchemaVersion({ type: 'integer', minimum: 1 }, 1.5)).toBe(
      false
    )
    expect(acceptsSchemaVersion({ enum: [1, 2] }, '2')).toBe(false)
  })
})
