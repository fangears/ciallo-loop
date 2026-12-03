// Build the DSH client using the isolated plugin-data UI dependencies.
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readFile, writeFile } from 'node:fs/promises'
import { GENERIC_IDENTITY, GENERIC_SECTIONS } from './scenario-defaults.js'
import { createSectionDrafts, commitSectionDraft, toggleSectionDraft, savedSections, saveBaseline, mergeScenarioChanges } from './section-drafts.js'

const root = dirname(fileURLToPath(import.meta.url))
const buildRoot = process.env.CIALLO_UI_BUILD_ROOT || join(homedir(), 'Library/Application Support/deepseek-harness/plugins-data/ciallo-loop/ui-build')
const buildRequire = createRequire(join(buildRoot, 'package.json'))
const { build } = buildRequire('esbuild')
const result = await build({
  entryPoints: [join(root, 'ui-library.js')], bundle: true, platform: 'browser',
  format: 'cjs', external: ['react', 'react-dom'], minify: true, write: false,
  nodePaths: [join(buildRoot, 'node_modules')], legalComments: 'inline',
})
const source = await readFile(join(root, 'client.source.js'), 'utf8')
const marker = '/* CIALLO_UI_LIBRARY */'
if (source.split(marker).length !== 2) throw new Error('Expected exactly one UI bundle marker')
const library = `let UI = null\n    try {\n      const module = { exports: {} }\n      ;(function(require, module, exports) {\n${result.outputFiles[0].text}\n      })(require, module, module.exports)\n      UI = module.exports\n    } catch (error) {\n      console.warn('Plain-speak: Radix UI unavailable; using native switch', error)\n    }`
const identityMarker = '/* CIALLO_GENERIC_IDENTITY */ null'
if (source.split(identityMarker).length !== 2) throw new Error('Expected exactly one generic identity marker')
const sectionsMarker = '/* CIALLO_GENERIC_SECTIONS */ null'
if (source.split(sectionsMarker).length !== 2) throw new Error('Expected exactly one generic sections marker')
const draftsMarker = '/* CIALLO_SECTION_DRAFTS */'
const editorMarker = '/* CIALLO_RICH_EDITOR */'
if (source.split(draftsMarker).length !== 2 || source.split(editorMarker).length !== 2) throw new Error('Expected exactly one editor and drafts marker')
const drafts = [createSectionDrafts, commitSectionDraft, toggleSectionDraft, savedSections, saveBaseline, mergeScenarioChanges].map((fn) => fn.toString()).join('\n')
const editor = await readFile(join(root, 'rich-editor.source.js'), 'utf8')
await writeFile(join(root, 'client.js'), source.replace(marker, library).replace(identityMarker, JSON.stringify(GENERIC_IDENTITY)).replace(sectionsMarker, JSON.stringify(GENERIC_SECTIONS)).replace(draftsMarker, () => drafts).replace(editorMarker, () => editor))
console.log('Built client.js with Radix UI switch')
