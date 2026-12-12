#!/usr/bin/env node
/**
 * Генерирует lib/mcp/api-catalog.generated.ts — карту всех маршрутов app/api
 * для «שער» חיבור Claude (lib/mcp/gateway.ts): путь, методы, краткое описание
 * (первый /** … *\/ комментарий файла) и ленивый импорт обработчика.
 *
 *   node scripts/gen-mcp-api-catalog.mjs          — перезаписать файл
 *   node scripts/gen-mcp-api-catalog.mjs --check  — только проверить (exit 1, если устарел)
 *
 * Тест lib/mcp/api-catalog.test.ts падает, если файл устарел: после
 * добавления/удаления маршрута запустите генератор.
 */
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const API_DIR = join(ROOT, 'app', 'api')
const OUT = join(ROOT, 'lib', 'mcp', 'api-catalog.generated.ts')
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

function walk(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (name === 'route.ts') out.push(p)
  }
  return out
}

function methodsOf(src) {
  return METHODS.filter(m =>
    new RegExp(`export\\s+(async\\s+)?function\\s+${m}\\b`).test(src)
    || new RegExp(`export\\s+const\\s+${m}\\b`).test(src)
    || new RegExp(`export\\s*\\{[^}]*\\b(as\\s+)?${m}\\b[^}]*\\}`).test(src))
}

function summaryOf(src) {
  const m = /\/\*\*([\s\S]*?)\*\//.exec(src)
  if (!m) return ''
  const text = m[1].split('\n').map(l => l.replace(/^\s*\*\s?/, '').trim()).filter(Boolean).join(' ')
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 400 ? flat.slice(0, 399) + '…' : flat
}

export function buildCatalogSource() {
  const rows = walk(API_DIR).map(file => {
    const rel = relative(join(ROOT, 'app'), file).split(sep).join('/')   // api/x/[id]/route.ts
    const dir = rel.replace(/\/route\.ts$/, '')
    const src = readFileSync(file, 'utf8')
    return { path: '/' + dir, methods: methodsOf(src), summary: summaryOf(src), importPath: `@/app/${dir}/route` }
  })
    // Сам MCP в карту не кладём: иначе цикл импорта (mcp → tools → карта → mcp).
    .filter(r => r.methods.length > 0 && r.path !== '/api/mcp' && !r.path.startsWith('/api/mcp/'))

  const lines = [
    '// Сгенерировано scripts/gen-mcp-api-catalog.mjs — не редактировать вручную.',
    '/* eslint-disable */',
    "import type { ApiRouteEntry } from './gateway-types'",
    '',
    'export const API_CATALOG: readonly ApiRouteEntry[] = [',
    ...rows.map(r => `  { path: ${JSON.stringify(r.path)}, methods: ${JSON.stringify(r.methods)}, summary: ${JSON.stringify(r.summary)}, load: () => import(${JSON.stringify(r.importPath)}) },`),
    ']',
    '',
  ]
  return lines.join('\n')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const src = buildCatalogSource()
  if (process.argv.includes('--check')) {
    let cur = ''
    try { cur = readFileSync(OUT, 'utf8') } catch { /* нет файла */ }
    if (cur !== src) { console.error('lib/mcp/api-catalog.generated.ts is out of date: run node scripts/gen-mcp-api-catalog.mjs'); process.exit(1) }
    console.log('API catalog is up to date')
  } else {
    writeFileSync(OUT, src)
    console.log(`Wrote ${relative(ROOT, OUT)}`)
  }
}
