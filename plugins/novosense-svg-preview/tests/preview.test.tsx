// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { apply, Fence } from '../src/client'
import { parse, sanitized, rasterize } from '../src/svg'
import { css } from '../src/styles'
import zh from '../locale/zh.json'
import en from '../locale/en.json'

const code = '<svg width="120px" height="60"><line x2="60" stroke="black"/></svg>'
let root: Root
let host: HTMLElement
const blobs: Blob[] = []
const revoke = vi.fn()
const click = vi.fn()
const copy = vi.fn()
const drawn = vi.fn()
function render(value = code, streaming = false) {
  act(() => root.render(<Fence code={value} streaming={streaming} t={key => zh[key]}><pre>{value}</pre></Fence>))
}
async function press(text: string) {
  await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === text)!.click())
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  blobs.length = 0
  vi.clearAllMocks()
  Object.assign(URL, { createObjectURL: (blob: Blob) => 'blob:'+blobs.push(blob), revokeObjectURL: revoke })
  Object.assign(navigator, { clipboard: { writeText: copy } })
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () {
    if (this.open) { this.open = false; this.dispatchEvent(new Event('close')) }
  }
  HTMLAnchorElement.prototype.click = function () { click(this.download) }
  HTMLImageElement.prototype.decode = async () => {}
  Object.assign(HTMLCanvasElement.prototype, {
    getContext: () => ({ drawImage: drawn, fillRect: vi.fn() }),
    toBlob: (cb: BlobCallback) => cb(new Blob(['png'], {type:'image/png'})),
  })
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
it('registers only svg, with lifecycle disposers and matching dictionaries', () => {
  const dispose: (() => void)[] = []
  const register = vi.fn(() => vi.fn())
  apply({effect:f=>dispose.push(f()), slots:{inject:(_,f)=>f(), register}, locale:{register:()=>vi.fn()}})
  expect(register).toHaveBeenCalledWith(expect.objectContaining({name:'conversation.chat.markdown.fence',key:'svg'}), Fence)
  expect(Object.keys(zh)).toEqual(Object.keys(en))
  dispose.reverse().forEach(d=>d())
  expect(document.querySelector('style[data-plugin-css]')).toBeNull()
})
it('preserves host source while streaming, even for complete XML', () => {
  render(code, true)
  expect(host.querySelector('pre')?.textContent).toBe(code)
  expect(blobs).toHaveLength(0)
  render()
  expect(host.querySelector('img')?.getAttribute('src')).toBe('blob:1')
  expect(blobs[0].type).toBe('image/svg+xml')
})
it('revokes on update, source switch and unmount', async () => {
  render()
  render('<svg/>')
  expect(revoke).toHaveBeenCalledWith('blob:1')
  await press(zh.source)
  expect(revoke).toHaveBeenCalledWith('blob:2')
  expect(host.querySelector('pre')).toBeTruthy()
  await press(zh.preview)
  act(() => root.render(null))
  expect(revoke).toHaveBeenCalledWith('blob:3')
})
it('allocates a separate lightbox image and releases it on close', async () => {
  render()
  await press(zh.zoom)
  expect(host.querySelector('dialog[open] img')).toBeTruthy()
  await press(zh.close)
  expect(revoke.mock.calls).toEqual([['blob:2']])
})
it('switches paper without allocating another image', async () => {
  render()
  await press(zh.dark)
  expect(host.querySelector('[data-dark=true]')).toBeTruthy()
  await press(zh.light)
  expect(host.querySelector('[data-dark=false]')).toBeTruthy()
  expect(blobs).toHaveLength(1)
})
it.each(['<svg>', '<html/>', '<svg xmlns="urn:wrong"/>', '<!DOCTYPE svg><svg/>'])('retains invalid XML or wrong root %s', value => {
  render(value)
  expect(host.querySelector('pre')?.textContent).toBe(value)
  expect(host.textContent).toContain(zh.invalid)
  expect(blobs).toHaveLength(0)
})
it('limits UTF-8 bytes before parsing', () => {
  render('<svg>'+'中'.repeat(175000)+'</svg>')
  expect(host.textContent).toContain(zh.large)
  expect(blobs).toHaveLength(0)
})
it('repairs viewBox and bounds the raster dimensions', () => {
  expect(parse(code)).toMatchObject({svg:expect.stringContaining('viewBox="0 0 120 60"'),width:240,height:120})
  expect(parse('<svg viewBox="0 0 8000 2000"/>')).toMatchObject({width:4096,height:1024})
})
it('copies the exact source and downloads a passive XML document', async () => {
  const unsafe = `<svg xmlns:xlink="http://www.w3.org/1999/xlink" onload="bad()"><script>bad()</script>
    <style>@import 'https://outside'</style><foreignObject><iframe/></foreignObject>
    <a href="javascript:bad()"><text>bad</text></a><image href="//outside"/>
    <use xlink:href="https://outside"/><use href="#local"/><set attributeName="href" to="//outside"/>
    <rect id="local" onclick="bad()" style="fill:red;stroke:url(//outside)" filter="url(//outside)"/></svg>`
  render(unsafe)
  await press(zh.copy)
  expect(copy).toHaveBeenCalledWith(unsafe)
  await press(zh.svg)
  expect(click).toHaveBeenCalledWith('drawing.svg')
  const blob = blobs.at(-1)!
  const result = await new Promise<string>(resolve => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.readAsText(blob)
  })
  expect(result).not.toMatch(/script|onload|onclick|bad|outside|foreignObject|iframe|<set|<style/i)
  expect(result).toContain('fill="red"')
  expect(result).toContain('href="#local"')
  expect(sanitized({svg:result,width:1,height:1})).toBe(result)
})
it('rasterizes in image mode and revokes the temporary URL', async () => {
  render()
  await press(zh.png)
  expect(drawn).toHaveBeenCalledWith(expect.any(Image),0,0,240,120)
  expect(click).toHaveBeenCalledWith('drawing.png')
  expect(revoke).toHaveBeenCalledWith('blob:2')
  expect(blobs.at(-1)?.type).toBe('image/png')
})
it('cleans up failed PNG decoding', async () => {
  HTMLImageElement.prototype.decode = async () => { throw Error('decode') }
  await expect(rasterize({svg:code,width:100,height:50}, false)).rejects.toThrow()
  expect(revoke).toHaveBeenCalledWith('blob:1')
})
it('falls back to source on browser image error', () => {
  render()
  act(() => { host.querySelector('img')!.dispatchEvent(new Event('error')) })
  expect(host.textContent).toContain(zh.invalid)
  expect(revoke).toHaveBeenCalledWith('blob:1')
})
it('wraps controls at 390px without hiding actions or importing DSH internals', () => {
  expect(css).toContain('max-width:390px')
  expect(css).toContain('flex-wrap:wrap')
  expect(css).not.toMatch(/overflow-x:hidden|display:none/)
  for (const file of ['src/index.ts','src/client.tsx','src/svg.ts','src/styles.ts'])
    expect(readFileSync(file,'utf8')).not.toContain('@deepseek-ai/')
})
