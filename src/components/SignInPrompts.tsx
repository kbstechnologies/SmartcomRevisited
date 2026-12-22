import { useEffect, useState } from 'react'
import VariableForm from './VariableForm'
import { call } from '../lib/api'
import type { AwsSignInPrompt } from '@shared/aws'
import type { FormField } from '@shared/types'

interface Question {
  requestId: string
  title: string
  message?: string
  prompts: Array<{ label: string; secret: boolean }>
}

/** Questions a server or AWS asks while signing in. Main window only. */
export default function SignInPrompts() {
  const [question, setQuestion] = useState<Question | null>(null)
  const [aws, setAws] = useState<AwsSignInPrompt | null>(null)

  useEffect(() => {
    // One may have been asked before this window finished loading.
    call<Question | null>('auth:pending').then(setQuestion, () => undefined)
    window.electronAPI.on('auth-question', setQuestion)
    window.electronAPI.on('aws-sign-in', setAws)
    return () => {
      window.electronAPI.off('auth-question', setQuestion)
      window.electronAPI.off('aws-sign-in', setAws)
    }
  }, [])

  const answer = (answers: string[] | null) => {
    if (question) void call('auth:answer', { requestId: question.requestId, answers })
  }

  return (
    <>
      {question && (
        <VariableForm
          key={question.requestId}
          title={question.title}
          description={question.message}
          hideNames
          submitLabel="Continue"
          fields={question.prompts.map(
            (prompt, index): FormField => ({
              name: String(index),
              label: prompt.label,
              type: prompt.secret ? 'password' : 'text',
              // Some servers accept an empty answer, so it is not refused here.
              required: false,
              defaultValue: '',
              options: [],
            })
          )}
          onSubmit={(values) =>
            answer(question.prompts.map((_prompt, index) => values[String(index)] ?? ''))
          }
          onCancel={() => answer(null)}
        />
      )}

      {aws && (
        <div
          role="status"
          className="fixed bottom-10 left-1/2 -translate-x-1/2 z-[61] max-w-md rounded-lg bg-gray-800 border border-blue-600 shadow-xl px-4 py-3 text-sm text-gray-200"
        >
          <p>Finish signing in to AWS in your browser.</p>
          <p className="mt-1 text-xs text-gray-400">
            Check that it shows this code:{' '}
            <span className="font-mono text-base text-white">{aws.userCode}</span>
          </p>
        </div>
      )}
    </>
  )
}
