/** What the band above the prompt shows; computed by the ticker, read while drawing. */
export type View =
  | {
      kind: 'live'
      /** time left for the whole turn, all steps: "2m–4m", or null with no history yet */
      range: string | null
      /** the current task-list step alone: "step 4/5: ~40s left", or null with no task list */
      step: string | null
      /** what the estimate rests on when there's no task list, e.g. "similar past turns" */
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
