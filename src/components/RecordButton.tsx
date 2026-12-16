import { useEffect, useState } from 'react'
import { clsx } from 'clsx'
import { useStore } from '../store/useStore'
import MacroForm from './MacroForm'
import {
  buildRecordedSteps,
  readScreen,
  startRecording,
  stopRecording,
  subscribeToRecording,
  suggestButtonName,
} from '../lib/buttonRecorder'
import type { Macro } from '@shared/types'

interface RecordButtonProps {
  /** The terminal in front, or null when the visible pane is not a terminal. */
  sessionId: string | null
}

/**
 * Record → type as usual → Stop → the button editor opens with the recorded
 * lines as steps (each one waits for the prompt it was typed at). Nothing is
 * saved until the operator presses Save in the editor; Cancel throws it away.
 */
export default function RecordButton({ sessionId }: RecordButtonProps) {
  const macroSets = useStore((state) => state.macroSets)
  const [recording, setRecording] = useState(false)
  const [count, setCount] = useState(0)
  const [draft, setDraft] = useState<Macro | null>(null)

  useEffect(() => {
    if (!sessionId) {
      setRecording(false)
      setCount(0)
      return
    }
    return subscribeToRecording(sessionId, (isOn, lines) => {
      setRecording(isOn)
      setCount(lines)
    })
  }, [sessionId])

  const toggle = () => {
    if (!sessionId) return
    if (!recording) {
      startRecording(sessionId, readScreen(sessionId))
      return
    }
    const entries = stopRecording(sessionId)
    if (entries.length === 0) return
    setDraft({
      setId: macroSets[0]?.id ?? '',
      name: suggestButtonName(entries),
      description: 'Built by Record. Check each step before saving.',
      steps: buildRecordedSteps(entries),
      fields: [],
      placeholders: [],
      confirmBeforeRun: false,
    } as Macro)
  }

  return (
    <>
      <button
        onClick={toggle}
        disabled={!sessionId}
        title={
          recording
            ? 'Stop recording and open the recorded button in the editor'
            : 'Record what you type here and build a button from it (passwords are never recorded)'
        }
        className={clsx(
          'flex items-center gap-1 px-2 py-1 text-xs rounded border transition-colors disabled:opacity-40',
          recording
            ? 'bg-red-700 border-red-500 text-white'
            : 'bg-gray-700 border-gray-600 text-gray-300 hover:bg-gray-600'
        )}
      >
        <span
          className={clsx('inline-block w-2 h-2 rounded-full', recording ? 'bg-white animate-pulse' : 'bg-red-500')}
        />
        {recording ? `Stop (${count})` : 'Record'}
      </button>
      {draft && <MacroForm macro={draft} onClose={() => setDraft(null)} />}
    </>
  )
}
