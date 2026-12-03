import { test } from 'node:test'
import assert from 'node:assert/strict'
import { articleSourceName, articlesHeading, formatArticleDate } from '../utils/explorer-content-format.ts'

const art = (source: 'zelcore' | 'ssp') => ({ id: `${source}:a`, source, title: 't', url: 'https://example.com/a', pinned: false })

test('articlesHeading names only the sources shown', () => {
  assert.equal(articlesHeading([art('zelcore')]), 'News from Zelcore')
  assert.equal(articlesHeading([art('ssp')]), 'News from SSP')
  assert.equal(articlesHeading([art('ssp'), art('zelcore'), art('ssp')]), 'News from Zelcore and SSP')
  assert.equal(articlesHeading([]), 'News')
})

test('articleSourceName maps known sources', () => {
  assert.equal(articleSourceName('zelcore'), 'Zelcore')
  assert.equal(articleSourceName('ssp'), 'SSP')
})

test('formatArticleDate uses a fixed en-US UTC format and tolerates bad input', () => {
  assert.equal(formatArticleDate('2026-11-30T07:02:28.000Z'), 'Nov 30, 2026')
  assert.equal(formatArticleDate('2026-12-01T23:59:59-05:00'), 'Dec 2, 2026')
  assert.equal(formatArticleDate('not a date'), '')
  assert.equal(formatArticleDate(undefined), '')
  assert.equal(formatArticleDate(''), '')
})
