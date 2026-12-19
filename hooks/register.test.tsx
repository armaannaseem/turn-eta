import { expect, test } from 'claude-code/testing'

const BAND = { plugin: 'turn-eta', component: 'AbovePrompt', props: { hasSurvey: false } } as const

const seed = (value: unknown) => () => ({ value: { value, version: 1 } })

test('band shows the range, basis and running tool, on every surface', async ($, on) => {
  on(
    'state.get',
    seed({ kind: 'live', range: '2m–4m', step: 'step 2/5: ~40s left', basis: 'similar past turns', elapsed: '1m 05s', paused: false, tool: 'npm test running, usually 48s', confident: true, over: false }),
  )
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface } as never)
    expect((await ui.find({ type: 'Text', text: /All done in 2m–4m/ }))?.text).toBe('⏱ All done in 2m–4m')
    expect((await ui.find({ type: 'Text', text: /npm test/ }))?.text).toBe(' · step 2/5: ~40s left · npm test running, usually 48s · 1m 05s active')
    await ui.unmount()
  }
})

test('band says the clock is paused while waiting on the person', async ($, on) => {
  on('state.get', seed({ kind: 'live', range: '1m–2m', step: null, basis: 'x', elapsed: '20s', paused: true, tool: null, confident: false, over: false }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect((await ui.find({ type: 'Text', text: /paused/ }))?.text).toBe('⏱ ETA paused: waiting for you')
  await ui.unmount()
})

test('with no history it says so instead of guessing', async ($, on) => {
  on('state.get', seed({ kind: 'live', range: null, step: null, basis: 'learning your turn times', elapsed: '9s', paused: false, tool: null, confident: false, over: false }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect((await ui.find({ type: 'Text', text: /Working/ }))?.text).toBe('⏱ Working')
  expect((await ui.find({ type: 'Text', text: /few turns/ }))?.text).toBe(' · ETA appears after a few turns · 9s active')
  await ui.unmount()
})

test('after a turn: actual time next to the first estimate', async ($, on) => {
  on('state.get', seed({ kind: 'last', took: '3m 10s', predicted: '2m–4m', inside: true }))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' } as never)
  expect((await ui.find({ type: 'Text' }))?.text).toBe('⏱ Last turn took 3m 10s of active time · first estimate 2m–4m ✓')
  await ui.unmount()
})
