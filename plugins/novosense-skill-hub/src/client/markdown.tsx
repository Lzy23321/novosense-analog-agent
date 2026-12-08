import { createElement, type ReactNode } from 'react'
import { Code } from './ui'

// Every piece of file content becomes a React text child. Only these elements and
// absolute HTTP(S) destinations can be produced by the reader.
function webLink(destination: string) {
  if (!/^https?:\/\//i.test(destination)) return undefined
  try { return new URL(destination).href } catch { return undefined }
}

function inline(text: string, allowLinks = true): ReactNode[] {
  type Frame = { mark: string; children: ReactNode[] }
  const stack: Frame[] = [{ mark: '', children: [] }]
  const tokens = /\\([\\*`[\]()|])|`([^`\n]+)`|\[([^[\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))*)\)|\*\*|\*/g
  let end = 0
  for (const token of text.matchAll(tokens)) {
    const [match, escaped, code, label, destination] = token
    const at = token.index!
    const frame = stack[stack.length - 1]
    if (at > end) frame.children.push(text.slice(end, at))
    end = at + match.length
    if (escaped !== undefined) frame.children.push(escaped)
    else if (code !== undefined) frame.children.push(<code key={at}>{code}</code>)
    else if (label !== undefined) {
      const href = allowLinks && webLink(destination)
      const children = allowLinks ? inline(label, false) : label
      frame.children.push(href
        ? <a key={at} href={href} target="_blank" rel="noopener noreferrer">{children}</a>
        : <span key={at}>{children}</span>)
    } else if (frame.mark === match && /\S/.test(text.charAt(at - 1))) {
      stack.pop()
      stack[stack.length - 1].children.push(createElement(match === '**' ? 'strong' : 'em', { key: at }, frame.children))
    } else if (stack.length < 4 && /\S/.test(text.charAt(end))) {
      stack.push({ mark: match, children: [] })
    } else frame.children.push(match)
  }
  const last = stack[stack.length - 1]
  if (end < text.length) last.children.push(text.slice(end))
  while (stack.length > 1) {
    const unfinished = stack.pop()!
    stack[stack.length - 1].children.push(unfinished.mark, unfinished.children)
  }
  return stack[0].children
}

const fence = /^\s*(`{3,}|~{3,})(.*)$/
const heading = /^ {0,3}(#{1,4})(?:[ \t]+(.*)|$)/
const rule = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/
const quote = /^ {0,3}> ?/
const marker = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/

function cells(line: string) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim())
}
function tableHead(lines: string[], i: number) {
  if (!lines[i].includes('|') || !lines[i + 1]?.includes('|')) return undefined
  const alignment = cells(lines[i + 1])
  if (!alignment.every(cell => /^:?-+:?$/.test(cell))) return undefined
  const columns = cells(lines[i])
  return columns.length === alignment.length ? columns : undefined
}

function blocks(lines: string[], depth = 0): ReactNode[] {
  if (depth >= 12) return [<Code key="nested">{lines.join('\n')}</Code>]
  const nodes: ReactNode[] = []
  let i = 0
  while (i < lines.length) {
    const start = i
    const line = lines[i++]
    if (!line.trim()) continue
    const opening = fence.exec(line)
    const title = heading.exec(line)
    const item = marker.exec(line)
    if (opening) {
      const closing = new RegExp('^\\s*' + opening[1][0] + '{' + opening[1].length + ',}\\s*$')
      const code: string[] = []
      while (i < lines.length && !closing.test(lines[i])) code.push(lines[i++])
      if (i < lines.length) i++
      nodes.push(<Code key={start}>{code.join('\n')}</Code>)
    } else if (title) {
      nodes.push(createElement('h' + title[1].length, { key: start }, inline(title[2] ?? '')))
    } else if (rule.test(line)) {
      nodes.push(<hr key={start}/>)
    } else if (quote.test(line)) {
      const quoted = [line.replace(quote, '')]
      while (i < lines.length && quote.test(lines[i])) quoted.push(lines[i++].replace(quote, ''))
      nodes.push(<blockquote key={start}>{blocks(quoted, depth + 1)}</blockquote>)
    } else if (item) {
      const ordered = /^\d/.test(item[2])
      const indent = item[1].length
      const items: ReactNode[] = []
      let current: RegExpExecArray | null = item
      while (current && current[1].length === indent && /^\d/.test(current[2]) === ordered) {
        const contentIndent = indent + current[2].length + current[3].length
        const content = [current[4]]
        while (i < lines.length) {
          if (!lines[i].trim()) { content.push(''); i++; continue }
          const leading = lines[i].match(/^[ \t]*/)![0].length
          if (leading <= indent) break
          content.push(lines[i++].slice(Math.min(leading, contentIndent)))
        }
        items.push(<li key={items.length}>{blocks(content, depth + 1)}</li>)
        current = i < lines.length ? marker.exec(lines[i]) : null
        if (current && current[1].length === indent && /^\d/.test(current[2]) === ordered) i++
      }
      nodes.push(ordered ? <ol key={start} start={parseInt(item[2], 10)}>{items}</ol> : <ul key={start}>{items}</ul>)
    } else {
      const columns = tableHead(lines, start)
      if (columns) {
        i++ // delimiter row
        const rows: ReactNode[] = []
        while (i < lines.length && lines[i].includes('|') && !fence.test(lines[i]) && !heading.test(lines[i])) {
          rows.push(<tr key={i}>{cells(lines[i++]).slice(0, columns.length).map((cell, j) => <td key={j}>{inline(cell)}</td>)}</tr>)
        }
        nodes.push(<div key={start} className="nsh-md-table" tabIndex={0}><table><thead>
          <tr>{columns.map((column, j) => <th key={j} scope="col">{inline(column)}</th>)}</tr>
        </thead><tbody>{rows}</tbody></table></div>)
      } else {
        const paragraph = [line]
        while (i < lines.length && lines[i].trim() && !fence.test(lines[i]) && !heading.test(lines[i]) &&
          !rule.test(lines[i]) && !quote.test(lines[i]) && !marker.test(lines[i]) && !tableHead(lines, i)) paragraph.push(lines[i++])
        nodes.push(<p key={start}>{inline(paragraph.join('\n'))}</p>)
      }
    }
  }
  return nodes
}

export function MarkdownView({ text }: { text: string }) {
  return <div className="nsh-md">{blocks(text.split(/\r\n?|\n/))}</div>
}
