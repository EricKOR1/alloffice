#!/usr/bin/env node
/**
 * Assemble the runtime of designed documents for the Windows installer: a Python and the
 * vendored hangeul-gosu engine, in apps/shell/build/design-runtime/{python,engine}. The win
 * config ships that folder as resources/hangeul-gosu (apps/hwp/src/main/designed-document.ts
 * looks for python/python.exe and engine/tools/build.py there).
 *
 * Python is the python.org NuGet package (a relocatable Windows layout: python.exe, its DLLs and
 * the standard library). The engine's packages are Windows wheels unpacked into its
 * Lib/site-packages. Every download is pinned by version and SHA-256 and checked before use, so
 * the script runs the same on any host (CI uses the Windows runner) and never runs what it
 * downloads.
 *
 *   node tools/build-design-runtime.mjs [--out <folder>]
 */
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const JSZip = require('jszip')

const PYTHON = {
  version: '3.13.17',
  url: 'https://api.nuget.org/v3-flatcontainer/python/3.13.17/python.3.13.17.nupkg',
  sha256: 'dce409744b088f94c6e37ba41f8100c384c27e029e843237364c602d30d475e5',
}

/** the engine's packages, as Windows x64 wheels for CPython 3.13 (vendor/hangeul-gosu/README.md) */
const WHEELS = [
  [
    'colorama-0.4.6-py2.py3-none-any.whl',
    '4f1d9991f5acc0ca119f9d443620b77f9d6b33703e51011c16baf57afb285fc6',
  ],
  [
    'lxml-6.2.1-cp313-cp313-win_amd64.whl',
    '312dcab1b25318de631490c7ba849bf4fcaa93715a3f79ac1ef05c4f2835a368',
  ],
  [
    'numpy-2.5.5-cp313-cp313-win_amd64.whl',
    'e0608d1585557b68dcb6a70a41654f7536567960afad79d91752d2863b242b68',
  ],
  [
    'olefile-0.47-py2.py3-none-any.whl',
    '543c7da2a7adadf21214938bb79c83ea12b473a4b6ee4ad4bf854e7715e13d1f',
  ],
  [
    'pillow-13.0.0-cp313-cp313-win_amd64.whl',
    '9dda0788a9932776a75d8bcc020076edc308ce2508b51f6739a45e3158b3fc42',
  ],
  [
    'pypdf-7.3.0-py3-none-any.whl',
    'bbd889459bc177355eac656becfcfc17ea80f8e6f89d988326c9da360c1cd6eb',
  ],
  [
    'python_hwpx-7.2.0-py3-none-any.whl',
    'aac65beeace6d4487926db41712f30e59e09b06f3cf5767b8348392733258831',
  ],
  [
    'qrcode-8.2-py3-none-any.whl',
    '16e64e0716c14960108e85d853062c9e8bba5ca8252c0b4d0231b9df4060ff4f',
  ],
  [
    'resvg_py-0.5.0-cp310-abi3-win_amd64.whl',
    '1f6b8956c4143dbfe107bcd35799d0dfd778a40a8cd537893c0bf489898a6c3c',
  ],
  [
    'xlrd-2.0.2-py2.py3-none-any.whl',
    'ea762c3d29f4cca48d82df517b6d89fbce4db3107f9d78713e48cd321d5c9aa9',
  ],
]

/** parts of the NuGet layout the engine never uses: headers, import libraries, pip */
const PYTHON_SKIP = [
  /^include\//,
  /^libs\//,
  /^Lib\/site-packages\//,
  /^Lib\/ensurepip\//,
  /^Lib\/idlelib\//,
  /^Lib\/tkinter\//,
  /^Lib\/turtledemo\//,
  /^DLLs\/(_tkinter|tcl|tk)/,
]

/** what of vendor/hangeul-gosu the engine reads when it builds and checks a design */
const ENGINE_PARTS = [
  'engine',
  'tools',
  'presets',
  'assets',
  'template',
  'docs',
  'LICENSE',
  'VERSION',
  'README.md',
]

const outArg = process.argv.indexOf('--out')
const OUT =
  outArg > 0 ? resolve(process.argv[outArg + 1]) : join(ROOT, 'apps/shell/build/design-runtime')
const CACHE = join(ROOT, 'node_modules/.cache/design-runtime')

async function download(url, sha256, name) {
  const cached = join(CACHE, name)
  if (existsSync(cached) && hash(readFileSync(cached)) === sha256) return readFileSync(cached)
  const response = await fetch(url)
  if (!response.ok) throw new Error(`download failed (${response.status}): ${url}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const got = hash(bytes)
  if (got !== sha256) throw new Error(`${name}: SHA-256 ${got}, expected ${sha256}`)
  mkdirSync(CACHE, { recursive: true })
  writeFileSync(cached, bytes)
  return bytes
}

/** PyPI's stable address of a wheel: packages/<python tag>/<first letter>/<project>/<file> */
function wheelUrl(name) {
  const parts = name.split('-')
  const project = parts[0]
  return `https://files.pythonhosted.org/packages/${parts[parts.length - 3]}/${project[0]}/${project}/${name}`
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Write the entries of a zip under `prefix` into `dest`, refusing any path that leaves it. */
async function unzip(bytes, dest, { prefix = '', skip = [] } = {}) {
  const zip = await JSZip.loadAsync(bytes)
  for (const entry of Object.values(zip.files)) {
    if (entry.dir || !entry.name.startsWith(prefix)) continue
    const rel = entry.name.slice(prefix.length)
    if (!rel || skip.some((rule) => rule.test(rel))) continue
    const target = resolve(dest, rel)
    if (!target.startsWith(resolve(dest) + sep))
      throw new Error(`zip entry leaves the folder: ${entry.name}`)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, await entry.async('nodebuffer'))
  }
}

/**
 * NOTICES.txt beside python/ and engine/: every bundled component with its license texts as it
 * ships them (Python's LICENSE.txt, each wheel's dist-info license files, the engine's LICENSE
 * and the Lucide icons' license). THIRD-PARTY-NOTICES.txt of the app points here.
 */
function writeNotices(python, engine) {
  const sections = [
    [
      'CPython ' + PYTHON.version + ' (Python Software Foundation License)',
      [join(python, 'LICENSE.txt')],
    ],
  ]
  const site = join(python, 'Lib', 'site-packages')
  for (const dir of readdirSync(site)
    .filter((d) => d.endsWith('.dist-info'))
    .sort()) {
    const files = listFiles(join(site, dir)).filter((f) =>
      /(^|[\\/])(licen[cs]es?|copying|notice)[^\\/]*$/i.test(f.slice(join(site, dir).length)),
    )
    sections.push([dir.replace(/\.dist-info$/, ''), files])
  }
  sections.push(['hangeul-gosu (MIT License)', [join(engine, 'LICENSE')]])
  sections.push([
    'Lucide icons in hangeul-gosu/assets (ISC License)',
    [join(engine, 'assets/LUCIDE-LICENSE.txt')],
  ])
  let out =
    'Third-party software in resources/hangeul-gosu (designed Hangul documents)\n' +
    '==========================================================================\n'
  for (const [title, files] of sections) {
    out += `\n\n${title}\n${'-'.repeat(title.length)}\n`
    for (const file of files) out += `\n${readFileSync(file, 'utf8').trim()}\n`
  }
  writeFileSync(join(OUT, 'NOTICES.txt'), out)
}

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  )
}

async function main() {
  rmSync(OUT, { recursive: true, force: true })
  const python = join(OUT, 'python')
  const nupkg = await download(PYTHON.url, PYTHON.sha256, `python.${PYTHON.version}.nupkg`)
  await unzip(nupkg, python, { prefix: 'tools/', skip: PYTHON_SKIP })
  if (!existsSync(join(python, 'python.exe')))
    throw new Error('the Python package has no python.exe')

  const sitePackages = join(python, 'Lib', 'site-packages')
  mkdirSync(sitePackages, { recursive: true })
  for (const [name, sha256] of WHEELS) {
    const wheel = await download(wheelUrl(name), sha256, name)
    // a wheel is installed by unpacking it; its .data folder holds only scripts the engine never
    // runs, and the packages' own test suites are left out
    await unzip(wheel, sitePackages, { skip: [/^[^/]+\.data\//, /\/tests\//] })
  }

  const engine = join(OUT, 'engine')
  for (const part of ENGINE_PARTS) {
    cpSync(join(ROOT, 'vendor/hangeul-gosu', part), join(engine, part), {
      recursive: true,
      filter: (path) => !path.includes('__pycache__'),
    })
  }
  writeNotices(python, engine)
  console.log(`design runtime: Python ${PYTHON.version}, ${WHEELS.length} wheels, engine → ${OUT}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
