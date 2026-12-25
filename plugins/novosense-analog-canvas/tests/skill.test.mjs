import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'
import { locateArtifacts } from '../src/host/artifact-locator.ts'

const { runtime } = await locateArtifacts()
const root = resolve(import.meta.dirname, '../../..')
const skill = await readFile(resolve(root, 'skills/corporate/ns-analog-canvas/SKILL.md'), 'utf8')
const batches = [...skill.matchAll(/```json\s*([\s\S]*?)```/g)].map(([, json]) => JSON.parse(json).actions).filter(Boolean)

test('the Canvas inverter example uses valid actions, marker names and MOS parameter keys', () => {
  expect(batches).toHaveLength(2)
  const [place, wire] = batches.map(actions => actions.map(action => runtime.AuthoringActionSchema.parse(action)))
  expect(place).toHaveLength(6)
  const ground = place.find(part => part.symbol === 'ground')
  expect(ground).toMatchObject({ id: 'GND1' })
  expect(ground).not.toHaveProperty('reference')
  expect(place.find(part => part.symbol === 'vdd-port')).toMatchObject({ reference: 'VDD' })
  expect(wire.filter(action => action.kind === 'connect')).toHaveLength(8)
  const sizes = wire.filter(action => action.kind === 'set-property')
  expect(Object.fromEntries(sizes.map(action => [action.target.id, action.set]))).toEqual({
    MP1: { w: '2u', l: '180n' }, MN1: { w: '1u', l: '180n' },
  })
})

// The Node SDK compiles actions and wires, but delegates editor commands to its host.
// Plan just the commands used by this example against a single in-memory document.
function planPlacement(project, document, instances) {
  const edits = []
  for (const item of instances) {
    const supply = runtime.model.isSupplyPortSymbol(item.symbolId)
    if (!supply && item.symbolId !== 'port') {
      const power = runtime.proposedStandalonePowerConnection(document, item)
      if (power.rejected) throw new Error(power.rejected)
      edits.push({ kind: 'add_instance', instance: item }, ...power.edits)
      continue
    }
    const { reference: name, ...instance } = item
    const netId = runtime.model.deriveStableId('net-cell-pin', item.id)
    const pin = { kind: 'terminal', instanceId: item.id, pinName: 'P' }
    const plan = runtime.planCreateCellPin(project, document.id, {
      instance, precedingEdits: edits, signalExpression: supply ? undefined : name,
      terminal: {
        id: runtime.model.deriveStableId('terminal', item.id), name, netId,
        direction: supply ? 'inout' : 'passive', interfaceInstanceIds: [item.id],
      },
      connectionEdits: [{ kind: 'connect_endpoints', from: pin, to: pin, newNetId: netId }],
    })
    edits.push(...plan.flatMap(step => step.edits))
  }
  return edits
}

function memoryHost() {
  let project = runtime.model.createEmptyProject('p1', 'Inverter', 'main')
  const resolver = new runtime.InMemorySymbolResolver(runtime.builtInSymbols)
  const getDocument = id => project.documents.find(doc => doc.id === id)
  return {
    getDocument, getProject: () => project, getResolver: () => resolver,
    planAuthoringCommand(documentId, command) {
      const document = getDocument(documentId)
      const plan = item => {
        switch (item.kind) {
          case 'place-components':
            return planPlacement(project, document, item.instances)
          case 'set-port-direction': {
            const { ports } = runtime.model.projectCellInterface(document.netlist)
            const port = ports.find(port => port.name === item.target.name)
            return runtime.planUpdateCellPortDirection(project, documentId, port.id, item.direction).flatMap(step => step.edits)
          }
          case 'set-properties':
            return [{ kind: 'set_instance_netlist', instanceId: item.instanceId, netlist: { parameters: item.parameters.set } }]
          default:
            throw new Error('Unsupported editor command: ' + item.kind)
        }
      }
      const edits = command.kind === 'batch' ? command.commands.flatMap(plan) : plan(command)
      return { structureEdits: [{ kind: 'transact_document', documentId, expectedRevision: document.revision, edits }] }
    },
    dispatchProjectTransaction(request) {
      const result = runtime.executeProjectTransaction(project, request, { symbolResolver: resolver })
      if (result.ok && result.applied) project = result.project
      return result
    },
    dispatchTransaction({ expectedStructureRevision, ...request }) {
      if (expectedStructureRevision !== undefined) expect(expectedStructureRevision).toBe(project.structureRevision)
      const result = runtime.executeTransaction(getDocument(request.documentId), request, { symbolResolver: resolver })
      if (result.ok && result.applied) project = { ...project, documents: [result.document] }
      return result
    },
    // The adapter may split wiring and property changes into separate transactions.
    atomically(run, keep) {
      const before = project
      let committed = false
      try {
        const result = run()
        committed = keep(result)
        return result
      } finally {
        if (!committed) project = before
      }
    },
  }
}

test('the Canvas editor applies both inverter batches and reports the intended nets', () => {
  const host = memoryHost()
  const service = runtime.agentAdapter.createAgentCircuitService({
    agentId: 'skill-test', host,
    permissions: { snapshot: true, render: false, sourceSpans: false, edit: { geometry: true, connectivity: true, presentation: true } },
  })
  const handle = payload => service.handle({ apiVersion: runtime.agentAdapter.AGENT_API_VERSION, documentId: 'main', ...payload })
  const apply = (id, actions) => handle({
    operation: 'transact', requestId: 'req-' + id, transactionId: 'tx-' + id, actions,
    expectedStructureRevision: host.getProject().structureRevision, expectedRevision: host.getDocument('main').revision,
  })
  const ground = batches[0].find(part => part.symbol === 'ground')
  const invalid = apply('ground', [{ ...ground, reference: 'VSS' }])
  expect(invalid.ok).toBe(false)
  expect(invalid.error?.message).toMatch(/omit reference/i)

  for (const [index, actions] of batches.entries()) {
    const result = apply(index, actions)
    expect(result.ok, result.error?.message).toBe(true)
    expect(result.applied).toBe(true)
  }
  const snapshot = handle({ operation: 'snapshot', requestId: 'read' })
  expect(snapshot.ok, snapshot.error?.message).toBe(true)
  const { nets, instances } = snapshot.snapshot.document
  expect(nets).toHaveLength(4)
  const pins = nets.map(net => [net.name, net.terminals.map(pin => pin.instanceId + '.' + pin.pinName).sort()])
  expect(Object.fromEntries(pins)).toEqual({
    VDD: ['MP1.B', 'MP1.S', 'VDD1.P'], 0: ['GND1.0', 'MN1.B', 'MN1.S'],
    IN: ['MN1.G', 'MP1.G', 'PIN_IN.P'], OUT: ['MN1.D', 'MP1.D', 'PIN_OUT.P'],
  })
  const part = id => instances.find(instance => instance.id === id)
  expect(part('MP1').parameters).toMatchObject({ w: '2u', l: '180n' })
  expect(part('MN1').parameters).toMatchObject({ w: '1u', l: '180n' })
  expect(part('PIN_IN').cellTerminal.direction).toBe('input')
  expect(part('PIN_OUT').cellTerminal.direction).toBe('output')
}, 20_000)

test('the Canvas skill documents naming and saving finished schematics with canvas_save', () => {
  expect(skill).toContain('canvas_save')
  expect(skill).toContain('projectName')
})
