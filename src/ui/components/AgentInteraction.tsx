import { CheckCircle2, Circle, Loader2 } from 'lucide-react'
import { useCallback, useState, type RefObject } from 'react'

import type { TodoItem } from '../../agent/types'
import { tPlain } from '../i18n'

interface PendingQuestion {
  question: string
  options?: string[]
  resolve: (answer: string) => void
}

/** 两个侧栏分别持有提问状态，避免把回答交给另一个调用者。 */
export function useAgentQuestion(abortRef?: RefObject<AbortController | null>) {
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null)
  const askUserInteractive = useCallback(
    (question: string, options?: string[], signal?: AbortSignal): Promise<string> => {
      return new Promise<string>((resolve) => {
        const effectiveSignal = signal ?? abortRef?.current?.signal
        let settled = false
        const finish = (answer: string) => {
          if (settled) return
          settled = true
          effectiveSignal?.removeEventListener('abort', onAbort)
          setPendingQuestion((current) => (current && current.resolve === finish ? null : current))
          resolve(answer)
        }
        const onAbort = () => finish(tPlain('(Task stopped by user)'))
        if (effectiveSignal?.aborted) {
          resolve(tPlain('(Task stopped by user)'))
          return
        }
        effectiveSignal?.addEventListener('abort', onAbort, { once: true })
        setPendingQuestion({ question, options, resolve: finish })
      })
    },
    [abortRef],
  )
  return { pendingQuestion, setPendingQuestion, askUserInteractive }
}

export function AgentTodo({ todos }: { todos: TodoItem[] }) {
  if (!todos.length) return null
  return (
    <div className="agent-todo-card">
      <strong>{tPlain('Todo')}</strong>
      <ul>
        {todos.map((item, index) => (
          <li key={index} className={item.status ?? 'pending'}>
            {item.status === 'completed' ? (
              <CheckCircle2 size={13} />
            ) : item.status === 'in_progress' ? (
              <Loader2 size={13} className="spin" />
            ) : (
              <Circle size={13} />
            )}
            <span>{item.content}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

export function AgentQuestion({ pendingQuestion }: { pendingQuestion: PendingQuestion }) {
  const [answerText, setAnswerText] = useState('')
  return (
    <div className="agent-question-card">
      <div className="agent-card-title">
        <strong>{tPlain('Agent asks')}</strong>
      </div>
      <p>{pendingQuestion.question}</p>
      {pendingQuestion.options && pendingQuestion.options.length > 0 && (
        <div className="agent-question-options">
          {pendingQuestion.options.map((option) => (
            <button
              key={option}
              className="dialog-button"
              onClick={() => {
                setAnswerText('')
                pendingQuestion.resolve(option)
              }}
            >
              {option}
            </button>
          ))}
        </div>
      )}
      <form
        className="agent-question-form"
        onSubmit={(event) => {
          event.preventDefault()
          const value = answerText.trim()
          if (!value) return
          setAnswerText('')
          pendingQuestion.resolve(value)
        }}
      >
        <input
          value={answerText}
          onChange={(event) => setAnswerText(event.target.value)}
          placeholder={tPlain('Type your answer…')}
          autoFocus
        />
        <button className="dialog-button primary" type="submit">
          {tPlain('Send answer')}
        </button>
      </form>
    </div>
  )
}
