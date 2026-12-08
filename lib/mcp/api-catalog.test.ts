import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildCatalogSource } from '../../scripts/gen-mcp-api-catalog.mjs'

describe('MCP API catalog', () => {
  it('is up to date with app/api (run node scripts/gen-mcp-api-catalog.mjs)', () => {
    const cur = readFileSync(join(__dirname, 'api-catalog.generated.ts'), 'utf8')
    expect(cur === buildCatalogSource()).toBe(true)
  })
})
