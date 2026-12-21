import { describe, expect, it } from 'vitest'
import { apply, name, SVG_PREVIEW_PROMPT_TEXT } from '../src/index.ts'

describe('novosense-svg-preview host', () => {
  it('registers a concise systemPrompt section encouraging proactive SVG diagrams when helpful', () => {
    const sections: Array<{ name: string; order: number; interpolate: boolean; text: string }> = []
    let disposed = false
    let cleanup: (() => void) | undefined
    apply({
      inject(services, mount) {
        expect(services).toEqual(['systemPrompt'])
        mount({
          effect(factory) {
            cleanup = factory()
          },
          systemPrompt: {
            section(def) {
              sections.push(def)
              return () => { disposed = true }
            },
          },
        })
      },
    })
    expect(name).toBe('novosense-svg-preview')
    expect(sections).toHaveLength(1)
    expect(sections[0]).toMatchObject({
      name: 'novosense-svg-preview:fence',
      order: 9890,
      interpolate: false,
      text: SVG_PREVIEW_PROMPT_TEXT,
    })
    expect(SVG_PREVIEW_PROMPT_TEXT).toContain('```svg')
    expect(SVG_PREVIEW_PROMPT_TEXT).toContain('其他任何配图比纯文字更直观的概念或原理场景')
    cleanup?.()
    expect(disposed).toBe(true)
  })
})
