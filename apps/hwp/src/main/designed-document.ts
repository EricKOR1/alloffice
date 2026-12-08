/**
 * A designed Hangul document from a JSON design the AI panel writes, made by the vendored
 * hangeul-gosu engine (vendor/hangeul-gosu, MIT): cover, colour theme, diagrams, tables.
 *
 * The engine is Python. The app runs the Python bundled with it (Windows installer:
 * resources/hangeul-gosu/python/python.exe) by its full path, with fixed arguments, without a
 * shell, in a new empty temporary folder that holds only the design (spec.json); the design
 * never reaches the command line (docs/security.md, "프로그램 실행"). Python starts isolated
 * (-I: no environment variables, no user site packages, no script folder on the path). A design
 * may not name a file: the engine would read it into the document, and the AI could then read it
 * back to the provider. The process is killed after BUILD_TIMEOUT_MS and when the app quits.
 */
import { execFile } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** most characters of a design the app hands the engine */
export const MAX_DESIGN_CHARS = 1_000_000
/** most bytes of a document the engine may make */
const MAX_OUTPUT_BYTES = 50 * 1024 * 1024
const BUILD_TIMEOUT_MS = 120_000
/** most characters of the engine's report handed back to the model */
const MAX_REPORT_CHARS = 4000

/** Where the engine and its Python are; null when this install has none. */
export interface DesignEngine {
  python: string
  root: string
}

export type DesignCheck = { ok: true; json: string; title: string } | { ok: false; error: string }

/** keys whose value names a file or a folder the engine would read */
const FILE_KEYS = new Set(['$data', 'images', 'path', 'file', 'src', 'image', 'font_file'])
/** an absolute path, a parent step, or a file name with an extension the engine reads */
const FILE_LIKE =
  /^(?:[a-zA-Z]:)?[\\/]|(?:^|[\\/])\.\.(?:[\\/]|$)|\.(?:png|jpe?g|gif|bmp|webp|svg|tiff?|xlsx?|xlsm|ods|csv|tsv|hwpx?|pdf|docx?|pptx?|ttf|otf|woff2?)$/i

/**
 * Check a design before it reaches the engine: a JSON object with a non-empty block list, within
 * MAX_DESIGN_CHARS, naming no file. Returns the JSON to write and a title for the file name.
 */
export function checkDesign(design: unknown): DesignCheck {
  let value: unknown = design
  if (typeof design === 'string') {
    if (design.length > MAX_DESIGN_CHARS) return { ok: false, error: 'the design is too long' }
    try {
      value = JSON.parse(design)
    } catch {
      return { ok: false, error: 'the design is not valid JSON' }
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'the design must be a JSON object with a "blocks" list' }
  }
  const blocks = (value as { blocks?: unknown }).blocks
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { ok: false, error: 'the design needs a non-empty "blocks" list' }
  }
  const named = fileNamedIn(value)
  if (named) {
    return {
      ok: false,
      error: `the design names a file (${named}); designs here cannot use files: leave pictures as scene or spot placeholders and write table values into the design`,
    }
  }
  const json = JSON.stringify(value)
  if (json.length > MAX_DESIGN_CHARS) return { ok: false, error: 'the design is too long' }
  return { ok: true, json, title: titleOf(value) }
}

/** The first key or string of a design that names a file, or null. */
function fileNamedIn(value: unknown, depth = 0): string | null {
  if (depth > 64) return 'a nesting too deep'
  if (typeof value === 'string') return FILE_LIKE.test(value.trim()) ? value.slice(0, 80) : null
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = fileNamedIn(item, depth + 1)
      if (found) return found
    }
    return null
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (FILE_KEYS.has(key)) return key
      const found = fileNamedIn(item, depth + 1)
      if (found) return found
    }
  }
  return null
}

/** The cover title of a design, or its running head, as one line. */
function titleOf(design: object): string {
  const blocks = (design as { blocks: unknown[] }).blocks
  for (const block of blocks) {
    const args = Array.isArray(block) ? block : null
    if (args && args[0] === 'cover') {
      const options = args.find(
        (arg, index) => index > 0 && arg && typeof arg === 'object' && !Array.isArray(arg),
      ) as { title?: unknown } | undefined
      const title = typeof args[1] === 'string' ? args[1] : options?.title
      if (typeof title === 'string' && title.trim()) return oneLine(title)
    }
    if (block && typeof block === 'object' && !Array.isArray(block)) {
      const typed = block as { type?: unknown; title?: unknown }
      if (typed.type === 'cover' && typeof typed.title === 'string' && typed.title.trim()) {
        return oneLine(typed.title)
      }
    }
  }
  const head = (design as { running_head?: unknown }).running_head
  return typeof head === 'string' && head.trim() ? oneLine(head) : ''
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** the engine runs one at a time; app quit kills the running one */
const running = new Set<ChildProcess>()

/** Kill a running engine (app quit). */
export function stopDesignBuilds(): void {
  for (const child of running) child.kill()
  running.clear()
}

export type DesignBuild =
  { ok: true; bytes: Uint8Array; report: string } | { ok: false; error: string; report?: string }

/**
 * Run the engine on a checked design: write it as spec.json into a new empty temporary folder,
 * run `python -I -X utf8 build.py spec.json out.hwpx --check` there, read out.hwpx, remove the folder.
 */
export async function buildDesign(engine: DesignEngine, json: string): Promise<DesignBuild> {
  const folder = await mkdtemp(join(tmpdir(), 'alloffice-design-'))
  try {
    await writeFile(join(folder, 'spec.json'), json, 'utf8')
    const build = join(engine.root, 'tools', 'build.py')
    const result = await new Promise<{ code: number | null; out: string; err: string }>((done) => {
      const child = execFile(
        engine.python,
        // -X utf8: -I ignores PYTHONUTF8, and on Windows the engine would then read its own
        // checks' Korean output in the ANSI code page and fail
        ['-I', '-X', 'utf8', build, 'spec.json', 'out.hwpx', '--check'],
        {
          cwd: folder,
          timeout: BUILD_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
          shell: false,
          env: designEnv(),
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          running.delete(child)
          const code = error && typeof error.code === 'number' ? error.code : error ? null : 0
          done({ code, out: String(stdout ?? ''), err: String(stderr ?? '') })
        },
      )
      running.add(child)
    })
    const report = clip(`${result.out}\n${result.err}`.trim())
    const outPath = join(folder, 'out.hwpx')
    if (!existsSync(outPath)) {
      return { ok: false, error: 'the engine did not make a document', report }
    }
    const bytes = new Uint8Array(await readFile(outPath))
    if (bytes.length === 0 || bytes.length > MAX_OUTPUT_BYTES) {
      return { ok: false, error: 'the engine made an empty or oversized document', report }
    }
    // a ZIP container, as every HWPX is
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      return { ok: false, error: 'the engine output is not an HWPX file', report }
    }
    return { ok: true, bytes, report }
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}

/** The engine's environment: the few variables Windows needs to start a process, and UTF-8. */
function designEnv(): NodeJS.ProcessEnv {
  // -I does not reach the checks the engine starts with sys.executable: these keep them off user
  // site packages and stop them writing bytecode into the install folder
  const env: NodeJS.ProcessEnv = {
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  }
  for (const key of ['SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

function clip(text: string): string {
  return text.length > MAX_REPORT_CHARS ? `${text.slice(0, MAX_REPORT_CHARS)}…` : text
}

/**
 * Find the engine. A packaged Windows app carries it in resources/hangeul-gosu (python/ and
 * engine/). A development run uses the repository's vendor/hangeul-gosu and the Python named by
 * ALLOFFICE_DESIGN_PYTHON (never one found on PATH). Elsewhere: null.
 */
export function findDesignEngine(options: {
  packaged: boolean
  resourcesPath: string
  appPath: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
}): DesignEngine | null {
  if (options.packaged) {
    if (options.platform !== 'win32') return null
    const base = join(options.resourcesPath, 'hangeul-gosu')
    const engine = { python: join(base, 'python', 'python.exe'), root: join(base, 'engine') }
    return existsSync(engine.python) && existsSync(join(engine.root, 'tools', 'build.py'))
      ? engine
      : null
  }
  const python = options.env.ALLOFFICE_DESIGN_PYTHON
  if (!python || !existsSync(python)) return null
  for (const up of ['..', '../..', '../../..', '../../../..']) {
    const root = resolve(options.appPath, up, 'vendor', 'hangeul-gosu')
    if (existsSync(join(root, 'tools', 'build.py'))) return { python, root }
  }
  return null
}

/** The design guide the model reads before it writes a design: the format and the parts. */
export async function readDesignGuide(engine: DesignEngine): Promise<string> {
  const [spec, parts] = await Promise.all([
    readFile(join(engine.root, 'docs', 'spec.md'), 'utf8'),
    readFile(join(engine.root, 'docs', 'parts.md'), 'utf8'),
  ])
  return `${spec}\n\n${parts}`
}

/** A safe file-name stem for a designed document (the rules of the other editors' AI files). */
export function designFileBase(title: string): string {
  const cleaned = String(title ?? '')
    // eslint-disable-next-line no-control-regex -- generated file names must reject controls
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, '_')
    .trim()
    .slice(0, 80)
    .trim()
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'Untitled'
}

/** `fileName` in `dir`, numbered (name-2.hwpx, name-3.hwpx) when the name is taken. */
export function uniqueDesignPath(dir: string, fileName: string): string {
  const dot = fileName.lastIndexOf('.')
  const base = dot > 0 ? fileName.slice(0, dot) : fileName
  const ext = dot > 0 ? fileName.slice(dot) : ''
  let candidate = join(dir, fileName)
  for (let i = 2; existsSync(candidate); i++) candidate = join(dir, `${base}-${i}${ext}`)
  return candidate
}
