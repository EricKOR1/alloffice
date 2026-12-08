/**
 * Designed documents (apps/hwp/src/main/designed-document.ts): the check a design passes before
 * the vendored hangeul-gosu engine sees it, and a real build when a Python with the engine's
 * packages is named in ALLOFFICE_DESIGN_PYTHON (the packaged app bundles one; CI has none).
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import init, { HwpDocument } from '@rhwp/core'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import {
  buildDesign,
  checkDesign,
  designFileBase,
  findDesignEngine,
  uniqueDesignPath,
} from '../src/main/designed-document'

const ROOT = resolve(__dirname, '..', '..', '..')
const ENGINE_ROOT = join(ROOT, 'vendor', 'hangeul-gosu')
const PYTHON = process.env.ALLOFFICE_DESIGN_PYTHON ?? ''

const DESIGN = {
  preset: 'formal',
  theme: 'navy-amber',
  running_head: '2027 과학 수업 운영 계획서',
  blocks: [
    [
      'cover',
      {
        title: 'HTML 과학 학습 자료로 여는\n탐구 수업',
        subtitle: '운영 계획서',
        org: '○○중학교',
        date: '2026. 12.',
      },
    ],
    ['page', 1],
    ['chapter', 'Ⅰ', '운영의 개요'],
    ['para', '입자 운동은 눈으로 볼 수 없어 교과서 그림만으로는 이해가 어렵다.'],
    {
      type: 'table',
      cols: [40, 100, 40],
      header: ['차시', '내용', '도구'],
      rows: [['1', '확산과 증발', 'HTML 자료']],
    },
  ],
}

describe('the check a design passes', () => {
  it('takes a design with blocks and names the file after its cover title', () => {
    const checked = checkDesign(JSON.stringify(DESIGN))
    expect(checked).toMatchObject({ ok: true, title: 'HTML 과학 학습 자료로 여는 탐구 수업' })
  })

  it('refuses what is not a design', () => {
    expect(checkDesign('not json').ok).toBe(false)
    expect(checkDesign('[]').ok).toBe(false)
    expect(checkDesign({ preset: 'formal', blocks: [] }).ok).toBe(false)
  })

  it('refuses a design that names a file the engine would read', () => {
    for (const bad of [
      { ...DESIGN, images: 'images' },
      { blocks: [['table', null, { $data: '대출.xlsx', get: 'body' }]] },
      { blocks: [['photo', 'C:\\Users\\me\\secret.png']] },
      { blocks: [['photo', '/etc/passwd']] },
      { blocks: [['para', '../../notes']] },
      { blocks: [['figure', 'chart.png']] },
    ]) {
      const checked = checkDesign(bad)
      expect(checked.ok, JSON.stringify(bad)).toBe(false)
    }
  })

  it('keeps ordinary text that only mentions slashes and dates', () => {
    expect(checkDesign({ blocks: [['para', '2026/12 운영, 참여율 3/4']] }).ok).toBe(true)
  })
})

describe('file names', () => {
  it('cleans a title and numbers a taken name', () => {
    expect(designFileBase('보고서: 1/2 "초안"')).toBe('보고서_ 1_2 _초안_')
    expect(designFileBase('  ')).toBe('Untitled')
    const dir = mkdtempSync(join(tmpdir(), 'design-name-'))
    writeFileSync(join(dir, '계획서.hwpx'), '')
    expect(uniqueDesignPath(dir, '계획서.hwpx')).toBe(join(dir, '계획서-2.hwpx'))
  })
})

describe('finding the engine', () => {
  it('uses the bundled one only on a packaged Windows app, and never a Python from PATH', () => {
    const base = { resourcesPath: '/nowhere', appPath: join(ROOT, 'apps', 'hwp'), env: {} }
    expect(findDesignEngine({ ...base, packaged: true, platform: 'linux' })).toBeNull()
    expect(findDesignEngine({ ...base, packaged: true, platform: 'win32' })).toBeNull()
    expect(findDesignEngine({ ...base, packaged: false, platform: 'linux' })).toBeNull()
  })
})

describe.skipIf(!PYTHON || !existsSync(PYTHON))('a real build', () => {
  it('makes an HWPX that the editor engine opens', async () => {
    const engine = findDesignEngine({
      packaged: false,
      resourcesPath: '',
      appPath: join(ROOT, 'apps', 'hwp'),
      platform: process.platform,
      env: { ALLOFFICE_DESIGN_PYTHON: PYTHON },
    })
    expect(engine?.root).toBe(ENGINE_ROOT)
    const checked = checkDesign(DESIGN)
    if (!checked.ok || !engine) throw new Error('setup')
    const built = await buildDesign(engine, checked.json)
    expect(built.ok, built.ok ? '' : `${built.error}\n${built.report}`).toBe(true)
    if (!built.ok) return
    expect(built.report).toContain('고칠 것 0')
    const require = createRequire(import.meta.url)
    await init({
      module_or_path: readFileSync(join(dirname(require.resolve('@rhwp/core')), 'rhwp_bg.wasm')),
    })
    const doc = new HwpDocument(built.bytes)
    expect(doc.pageCount()).toBeGreaterThanOrEqual(2)
    expect(doc.getTextRange(0, 0, 0, 1)).toBeDefined()
  }, 60_000)
})
