/** What the band above the prompt shows; computed by the ticker, read while drawing. */
export type View =
  | {
      kind: 'live'
      /** "2m–4m", or null when there is no history to estimate from yet */
      range: string | null
      basis: string
      elapsed: string
      paused: boolean
      /** a running tool and its usual time, e.g. "npm test running, usually 48s" */
      tool: string | null
      confident: boolean
      over: boolean
    }
  | { kind: 'last'; took: string; predicted: string | null; inside: boolean | null }

declare module 'claude-code' {
  interface PluginState {
    'turn-eta': { view: View | null }
  }
}
