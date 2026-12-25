/**
 * Focused unit tests for the Ebbinghaus forgetting-curve decay layer.
 * Run: node test/decay.test.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DECAY_DEFAULTS,
  FADED_INDEX_NOTE,
  applyMemoryDecay,
  classifyMemoryImportance,
  decayKey,
  decayStatePath,
  fuzzyTitle,
  loadDecayState,
  memoryRetention,
  normalizeDecayPolicy,
  recordMemoryMentions,
} from '../lib/memory/decay.js'
import { resolveIndexTarget } from '../lib/memory/memory-search.js'

let passed = 0
const test = (label, fn) => {
  fn()
  passed += 1
  console.log(`  ok  ${label}`)
}

const DAY = 86_400_000
const work = mkdtempSync(join(tmpdir(), 'dsh-memory-decay-'))
const savedHome = process.env.DSH_HOME
process.env.DSH_HOME = join(work, 'home')

try {
  const now = Date.now()
  const memoryPath = join(work, 'memory', 'entry.md')
  const stateFor = (mentions = 0, extra = {}) => ({
    version: 2,
    policy: { ...DECAY_DEFAULTS },
    records: mentions === 0 ? {} : { [decayKey(memoryPath)]: { mentions, lastMentionAt: 0, ...extra } },
  })

  test('Ebbinghaus default: R=1 at age 0 and 0.5 at one half-life', () => {
    assert.equal(memoryRetention(memoryPath, stateFor(0), now, now).retention, 1)
    assert.ok(Math.abs(memoryRetention(memoryPath, stateFor(0), now, now - DAY).retention - 0.5) < 1e-12)
    assert.ok(Math.abs(memoryRetention(memoryPath, stateFor(0), now, now - 2 * DAY).retention - 0.25) < 1e-12)
  })

  test('each mention grows the half-life by 2.5x, capped at 3650 days', () => {
    const halfLives = [0, 1, 2, 3, 4].map((m) => memoryRetention(memoryPath, stateFor(m), now, now - 10 * DAY).halfLifeDays)
    assert.deepEqual(halfLives, [1, 2.5, 6.25, 15.625, 39.0625])
    assert.equal(memoryRetention(memoryPath, stateFor(10), now, now - 10 * DAY).halfLifeDays, 3650)
  })

  test('more mentions mean higher retention at the same age', () => {
    const r = [0, 1, 2, 3].map((m) => memoryRetention(memoryPath, stateFor(m), now, now - 10 * DAY).retention)
    assert.ok(r[0] < r[1] && r[1] < r[2] && r[2] < r[3])
  })

  test('stage rules: 48h sensory window, short-term, long-term, faded', () => {
    const stage = (mentions, ageDays, extra = {}) =>
      memoryRetention(memoryPath, stateFor(mentions, extra), now, now - ageDays * DAY).stage
    assert.equal(stage(0, 1), 'sensory') // 24h, R=0.5
    assert.equal(stage(1, 49 / 24), 'short') // after 48h, H=2.5d, R>0.35
    assert.equal(stage(0, 40 / 24), 'faded') // before 48h, R<0.35: retention gate comes first
    assert.equal(stage(1, 4), 'faded') // 4d, R≈0.33
    assert.equal(stage(3, 10), 'long') // H=15.625d, R≈0.64
    assert.equal(stage(3, 25), 'faded') // even long-term fades when R<0.35
  })

  test('pinned is always long; missing files are unknown; future timestamps age 0', () => {
    const pinned = {
      version: 2,
      policy: { ...DECAY_DEFAULTS },
      records: { [decayKey(memoryPath)]: { mentions: 0, pinned: true, lastMentionAt: 0 } },
    }
    assert.equal(memoryRetention(memoryPath, pinned, now, now - 999 * DAY).stage, 'long')
    assert.equal(classifyMemoryImportance(join(work, 'missing.md'), stateFor(0), now), 'unknown')
    assert.equal(memoryRetention(memoryPath, stateFor(0), now, now + 5 * DAY).ageDays, 0)
  })

  test('policy validation and defaults (sensoryHours=48)', () => {
    assert.equal(DECAY_DEFAULTS.sensoryHours, 48)
    const p = normalizeDecayPolicy({
      baseHalfLifeDays: 3,
      mentionGrowth: 0.5,
      fadeBelow: 2,
      sensoryHours: -1,
      maxHalfLifeDays: 0.1,
      recentDays: 30,
    })
    assert.equal(p.baseHalfLifeDays, 3)
    assert.equal(p.mentionGrowth, 1)
    assert.equal(p.fadeBelow, 0.35)
    assert.equal(p.sensoryHours, 48)
    assert.equal(p.maxHalfLifeDays, 3)
    assert.equal(normalizeDecayPolicy(null).sensoryHours, 48)
  })

  test('fuzzyTitle drops leading stars and whitespace; never empty', () => {
    assert.equal(fuzzyTitle('  ★★★  标题  A  '), '标题 A')
    assert.equal(fuzzyTitle('★☆'), '（无标题）')
    assert.equal(fuzzyTitle('普通标题'), '普通标题')
  })

  test('v1 state migrates in place: records kept, new policy applied; mentions are counted', () => {
    mkdirSync(process.env.DSH_HOME, { recursive: true })
    writeFileSync(
      decayStatePath(),
      JSON.stringify({
        version: 1,
        policy: { recentDays: 30, longTermMentions: 3 },
        records: { [decayKey(memoryPath)]: { mentions: 2, lastMentionAt: 123, actions: { read: 2 } } },
      }),
    )
    const loaded = loadDecayState()
    assert.equal(loaded.version, 2)
    assert.deepEqual(loaded.policy, DECAY_DEFAULTS)
    assert.equal(loaded.records[decayKey(memoryPath)].mentions, 2)

    assert.equal(recordMemoryMentions([memoryPath, memoryPath], 5000), 1)
    const rec = loadDecayState().records[decayKey(memoryPath)]
    assert.equal(rec.mentions, 3)
    assert.equal(rec.lastMentionAt, 5000)
    assert.equal(rec.actions.read, 2)
  })

  test('applyMemoryDecay: index root is gist-only; legacy roots and explicit files are preserved', () => {
    const indexed = join(work, 'indexed')
    const legacy = join(work, 'legacy')
    mkdirSync(indexed, { recursive: true })
    mkdirSync(legacy, { recursive: true })
    const indexText = [
      '# Index',
      '',
      '- [★★★Active note](active.md) - stays',
      '- [★★Old note](faded.md) - drops',
      'plain line',
      '',
    ].join('\n')
    const paths = {
      index: join(indexed, 'MEMORY.md'),
      active: join(indexed, 'active.md'),
      faded: join(indexed, 'faded.md'),
      detail: join(indexed, 'detail.md'),
      explicit: join(indexed, 'explicit.md'),
      legacy: join(legacy, 'notes.md'),
    }
    writeFileSync(paths.index, indexText)
    for (const p of [paths.active, paths.faded, paths.detail, paths.explicit, paths.legacy]) writeFileSync(p, '# detail\n')
    const future = now + 100 * DAY
    const state = {
      version: 2,
      policy: { ...DECAY_DEFAULTS },
      records: { [decayKey(paths.active)]: { mentions: 8, lastMentionAt: future - DAY } },
    }
    const readable = [
      { id: 'a', path: paths.index, text: indexText, hash: 'h-index' },
      { id: 'b', path: paths.active, text: '# detail\n', hash: 'h-active' },
      { id: 'c', path: paths.faded, text: '# detail\n', hash: 'h-faded' },
      { id: 'd', path: paths.detail, text: '# detail\n', hash: 'h-detail' },
      { id: 'e', path: paths.explicit, text: '# explicit\n', hash: 'h-explicit' },
      { id: 'f', path: paths.legacy, text: '# legacy\n', hash: 'h-legacy' },
    ]
    const out = applyMemoryDecay(readable, state, future, { preservePaths: [paths.explicit] })
    const byPath = new Map(out.map((file) => [file.path, file]))
    assert.deepEqual([...byPath.keys()].sort(), [paths.index, paths.explicit, paths.legacy].sort())
    assert.ok(byPath.get(paths.index).text.includes('- [★★★Active note](active.md) - stays'))
    assert.ok(byPath.get(paths.index).text.includes('- Old note'))
    assert.ok(!byPath.get(paths.index).text.includes('- [★★Old note](faded.md)'))
    assert.ok(byPath.get(paths.index).text.includes(FADED_INDEX_NOTE))
    assert.equal(byPath.get(paths.index).text.split(FADED_INDEX_NOTE).length - 1, 1)
    assert.equal(byPath.get(paths.index).hash, undefined)
    assert.equal(byPath.get(paths.explicit).text, '# explicit\n')
    assert.equal(byPath.get(paths.legacy).text, '# legacy\n')
    // The projection never touches on-disk content.
    assert.equal(readFileSync(paths.index, 'utf8'), indexText)
  })

  test('index-link resolution is safe and root-relative', () => {
    assert.equal(resolveIndexTarget('/mem', '- [x](archive/a.md) - y'), 'archive/a.md')
    assert.equal(resolveIndexTarget('/mem', '- [x](<archive/a b.md>)'), 'archive/a b.md')
    assert.equal(resolveIndexTarget('/mem', '- [x](archive/a%20b.md)'), 'archive/a b.md')
    assert.equal(resolveIndexTarget('/mem', '- [x](https://example.com/a.md)'), undefined)
    assert.equal(resolveIndexTarget('/mem', '- [x](../outside.md)'), undefined)
    assert.equal(resolveIndexTarget('/mem', '- [x](archive/a.txt)'), undefined)
    assert.equal(resolveIndexTarget('/mem', 'not a link'), undefined)
  })
} finally {
  if (savedHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = savedHome
  rmSync(work, { recursive: true, force: true })
}

console.log(`\n${passed} decay tests passed`)
