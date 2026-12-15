import React from 'react'

function renderInline(line: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = []
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g
  let last = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = re.exec(line)) !== null) {
    if (match.index > last) nodes.push(line.slice(last, match.index))
    const tok = match[0]
    if (tok.startsWith('**') && tok.endsWith('**')) {
      nodes.push(<strong key={key++}>{tok.slice(2, -2)}</strong>)
    } else if (tok.startsWith('`') && tok.endsWith('`')) {
      nodes.push(<code key={key++} className="inline-code">{tok.slice(1, -1)}</code>)
    }
    last = match.index + tok.length
  }
  if (last < line.length) nodes.push(line.slice(last))
  return nodes
}

export function MarkdownView({ text, className = '' }: { text: string; className?: string }) {
  if (!text) return null
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: React.ReactNode[] = []
  let i = 0
  let k = 0

  while (i < lines.length) {
    const line = lines[i]
    if (line.trim().startsWith('```')) {
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      i++
      blocks.push(<pre key={k++} className="md-code"><code>{codeLines.join('\n')}</code></pre>)
      continue
    }

    // Markdown table
    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]+\s*$/.test(lines[i + 1])) {
      const parseRow = (row: string) => row.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
      const header = parseRow(line)
      i += 2
      const bodyRows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        bodyRows.push(parseRow(lines[i]))
        i++
      }
      blocks.push(
        <div key={k++} className="md-table-wrap">
          <table className="md-table">
            <thead><tr>{header.map((h, hi) => <th key={hi}>{renderInline(h)}</th>)}</tr></thead>
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{renderInline(cell)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      continue
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line)
    if (heading) {
      const level = heading[1].length
      const content = renderInline(heading[2])
      if (level === 1) blocks.push(<h2 key={k++} className="md-h1">{content}</h2>)
      else if (level === 2) blocks.push(<h3 key={k++} className="md-h2">{content}</h3>)
      else blocks.push(<h4 key={k++} className="md-h3">{content}</h4>)
      i++
      continue
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: React.ReactNode[] = []
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(<li key={items.length}>{renderInline(lines[i].replace(/^\s*[-*]\s+/, ''))}</li>)
        i++
      }
      blocks.push(<ul key={k++} className="md-list">{items}</ul>)
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: React.ReactNode[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(<li key={items.length}>{renderInline(lines[i].replace(/^\s*\d+\.\s+/, ''))}</li>)
        i++
      }
      blocks.push(<ol key={k++} className="md-list">{items}</ol>)
      continue
    }

    if (!line.trim()) {
      i++
      continue
    }

    blocks.push(<p key={k++} className="md-p">{renderInline(line)}</p>)
    i++
  }

  return <div className={`md-root ${className}`}>{blocks}</div>
}
