// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
export {}

export type Waiting = {
  key: string
  kind: string
  title: string
  why: string
  since: number | null
  /** Set for a run that waits for a decision: it can be answered from the panel. */
  executionId: string | null
  approveLabel: string | null
  rejectLabel: string | null
}
export type Run = {
  id: string
  title: string
  workflow: string
  /** running, awaitingInput, completed, failed, cancelled … as the engine names them. */
  status: string
  active: boolean
  /** The step's node name (what a retry takes) and its title (what a person reads). */
  step: string | null
  stepTitle: string | null
  startedAt: number | null
  error: string | null
}
export type WorkflowInput = { name: string; required: boolean }
export type Workflow = {
  name: string
  title: string
  steps: string[]
  /** True when a step waits for a person's decision. */
  asks: boolean
  inputs: WorkflowInput[]
}
export type BoardColumn = { name: string; count: number }
export type Board = { name: string; columns: BoardColumn[]; cards: number }
export type Card = { id: string; identifier: string | null; title: string; updatedAt: number | null }
export type BoardDetail = { name: string; columns: { name: string; count: number; cards: Card[] }[] }
export type Trigger = {
  name: string
  /** What it watches, in words: a board column, a schedule, a webhook. */
  watches: string
  /** The workflow or agent a firing starts. */
  starts: string
  broken: string | null
}
export type Bot = { name: string; title: string; state: string }
export type Snapshot = {
  /** False when Piu on this computer did not answer; `error` says why. */
  online: boolean
  error: string | null
  at: number
  waiting: Waiting[]
  runs: Run[]
  workflows: Workflow[]
  boards: Board[]
  triggers: Trigger[]
  bots: Bot[]
}
export type Done = { ok: boolean; error: string | null }

declare module 'orca' {
  interface PluginRequests {
    'piu.snapshot': { input: { fresh?: boolean }; output: Snapshot }
    'piu.respond': {
      input: { executionId: string; decision: 'approved' | 'rejected'; note?: string }
      output: Done
    }
    'piu.start': {
      input: { workflow: string; inputs: Record<string, string>; key: string }
      output: Done & { id: string | null }
    }
    'piu.cancel': { input: { id: string }; output: Done }
    /** Runs a failed run again from the step it stopped on. */
    'piu.retry': { input: { id: string; step: string }; output: Done }
    'piu.board': { input: { board: string }; output: { board: BoardDetail | null; error: string | null } }
    'piu.card.create': { input: { board: string; column: string; title: string }; output: Done }
    'piu.card.move': { input: { board: string; card: string; column: string }; output: Done }
  }
  interface PluginPanelEvents {
    'piu.changed': Snapshot
  }
}
