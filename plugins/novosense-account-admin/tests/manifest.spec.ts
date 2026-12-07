import { expect, it } from 'vitest'
import { readFile } from 'node:fs/promises'
import pkg from '../package.json'
import en from '../locale/en.json'
import zh from '../locale/zh.json'
import { Config } from '../src/index'

it('supports the DSH alpha marketplace and offline install', async () => {
  expect(pkg.engines.dsh).toBe('^0.2.3-alpha.3')
  for (const k of ['dependencies','optionalDependencies','peerDependencies']) expect(pkg).not.toHaveProperty(k)
  for (const k of ['install','preinstall','postinstall','prepare']) expect(pkg.scripts).not.toHaveProperty(k)
  expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
  expect(Object.values(zh).join('')).not.toMatch(/[（）]/)
  expect(Config({})).toMatchObject({ credentialRef:'NOVOSENSE_GATEWAY_KEY',onboardingEnabled:true })
  for (const file of [pkg.icon,pkg.dsh.bundle.patch,en.meta.detail])
    expect((await readFile(file)).length).toBeGreaterThan(0)
})
