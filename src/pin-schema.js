// The keywords a pin schema's `schemaVersion` rule may use and still be read:
// the workflows run without a schema compiler, so they read the few ways a
// rule says which numbers it takes, the same answer the backend's compiled
// check gives (backend-api `acceptsSchemaVersion`). Anything else is not read.
const READABLE = new Set([
  '$comment',
  'description',
  'title',
  'type',
  'const',
  'enum',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum'
])

function typeAccepts(type, version) {
  if (type === 'integer') {
    return Number.isInteger(version)
  }

  return type === 'number' && typeof version === 'number'
}

function limitsAccept(rule, version) {
  return (
    (rule.minimum === undefined || version >= rule.minimum) &&
    (rule.maximum === undefined || version <= rule.maximum) &&
    (rule.exclusiveMinimum === undefined || version > rule.exclusiveMinimum) &&
    (rule.exclusiveMaximum === undefined || version < rule.exclusiveMaximum)
  )
}

/**
 * Whether a release's `schemas/pin.schema.json` accepts a `schemaVersion`:
 * the `schemaVersion` property's own rule (a `const`, an `enum`, a range) is
 * asked, so the answer follows the schema and not a guess at its wording. A
 * rule that cannot be read this way accepts nothing.
 *
 * @param {unknown} rule - `properties.schemaVersion` of the parsed schema.
 * @param {unknown} version - A pin `schemaVersion`.
 * @returns {boolean} True when the rule accepts the version.
 */
function acceptsSchemaVersion(rule, version) {
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
    return false
  }

  if (Object.keys(rule).some((keyword) => !READABLE.has(keyword))) {
    return false
  }

  if ('type' in rule && !typeAccepts(rule.type, version)) {
    return false
  }

  if ('const' in rule && rule.const !== version) {
    return false
  }

  if (
    'enum' in rule &&
    !(Array.isArray(rule.enum) && rule.enum.includes(version))
  ) {
    return false
  }

  return typeof version === 'number' && limitsAccept(rule, version)
}

export { acceptsSchemaVersion }
