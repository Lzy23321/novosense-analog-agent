import React, { useMemo } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'

export function MathFormula({ expr, display = false }: { expr: string; display?: boolean }) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(expr, {
        displayMode: display,
        output: 'htmlAndMathml',
        throwOnError: false,
      })
    } catch {
      return expr
    }
  }, [expr, display])

  return (
    <span
      className={display ? 'math-display' : 'math-inline'}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}
