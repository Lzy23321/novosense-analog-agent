import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { formatClvLabel } from '../shared/clv-mention.ts'
import type { ClvCatalog } from './catalog-service.ts'
import { pageLimit, pageOffset } from './clv-index.ts'

export interface ToolRegistry {
  register(tool: ToolDefinition): () => void
}

const actions = ['status', 'list_libraries', 'list_cells', 'list_views', 'search'] as const

export function registerAgentTool(tools: ToolRegistry, catalog: ClvCatalog): () => void {
  return tools.register(defineTool({
    name: 'virtuoso_design_library',
    description: 'Read the bound Virtuoso libraries, cells and views in the current workspace. Resolve CLV references and locate their design files.',
    parameters: {
      action: { type: 'string', enum: actions, required: true },
      library: { type: 'string', description: 'Library name for list_cells or list_views.' },
      cell: { type: 'string', description: 'Cell name for list_views.' },
      query: { type: 'string', description: 'Case-insensitive name filter for search, list_libraries or list_cells.' },
      scope_library: { type: 'string', description: 'Restrict search to this library.' },
      include_invisible: { type: 'boolean', default: false, description: 'Include libraries marked Invisible in cds.lib.' },
      offset: { type: 'integer', default: 0, description: 'Zero-based result offset.' },
      limit: { type: 'integer', default: 25, description: 'Page size from 1 to 100.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          state: { type: 'string', enum: ['bound', 'unbound'] },
          cdsLibPath: { type: 'string' },
          designLibraries: { type: 'integer' },
          referenceLibraries: { type: 'integer' },
          warningCount: { type: 'integer' },
          indexing: { type: 'boolean' },
          truncated: { type: 'boolean' },
          total: { type: 'integer' },
          items: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                kind: { type: 'string', enum: ['library', 'cell', 'view'], required: true },
                label: { type: 'string', required: true },
                library: { type: 'string', required: true },
                cell: { type: 'string' },
                view: { type: 'string' },
                path: { type: 'string', required: true, description: 'Library, cell or view path. Unresolved environment variables are shown literally.' },
                group: { type: 'string', enum: ['design', 'reference'] },
                available: { type: 'boolean' },
                invisible: { type: 'boolean' },
                viewCount: { type: 'integer' },
              },
            },
          },
        },
      },
      render(_args, value) {
        let lines: string[]
        if (value.state === 'unbound') lines = ['This workspace has no bound cds.lib.']
        else if (value.items) {
          lines = [value.items.length + ' of ' + value.total + ' matches.',
            ...value.items.map(item => JSON.stringify(item.label) + '  ' + JSON.stringify(item.path))]
          if (value.indexing) lines.push('The search index is building.')
          if (value.truncated) lines.push('The search index reached its scan limit.')
        } else {
          lines = [
            'cds.lib: ' + JSON.stringify(value.cdsLibPath),
            value.designLibraries + ' design libraries, ' + value.referenceLibraries + ' reference libraries.',
            'Parser warnings: ' + value.warningCount + '.',
          ]
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const sessionId = exec.agent?.session.id
      if (!sessionId) throw new Error('The design library tool requires an active agent session')
      const request = { sessionId, signal: exec.signal, includeInvisible: args.include_invisible ?? false }
      if (args.limit !== undefined && pageLimit(args.limit) !== args.limit) throw new Error('limit must be between 1 and 100')
      if (args.offset !== undefined && pageOffset(args.offset) !== args.offset) throw new Error('offset must be a nonnegative safe integer')
      const limit = pageLimit(args.limit)
      const offset = pageOffset(args.offset)
      const query = args.query?.slice(0, 512)

      if (args.action === 'status' || args.action === 'list_libraries') {
        const status = await catalog.getWorkspaceStatus(request, { discover: false, startIndex: false })
        if (!status.binding) return { state: 'unbound' as const }
        const visible = status.libraries.filter(library => request.includeInvisible || !library.invisible)
        if (args.action === 'status') {
          const designLibraries = visible.filter(library => library.group === 'design').length
          return {
            state: 'bound' as const, cdsLibPath: status.binding.cdsLibPath, designLibraries,
            referenceLibraries: visible.length - designLibraries, warningCount: status.warnings.length,
          }
        }
        const libraries = visible.filter(library => library.name.toLowerCase().includes(query?.trim().toLowerCase() ?? ''))
        return {
          total: libraries.length,
          items: libraries.slice(offset, offset + limit).map(library => ({
            kind: 'library' as const, library: library.name, label: library.name, path: library.path,
            group: library.group, invisible: library.invisible, available: library.available,
          })),
        }
      }
      if (args.action === 'list_cells') {
        if (!args.library) throw new Error('list_cells requires a library name')
        const result = await catalog.listCells({ ...request, library: args.library, query, offset, limit })
        return {
          total: result.total,
          items: result.cells.map(({ library, cell, path, viewCount }) => ({
            kind: 'cell' as const, library, cell, label: formatClvLabel({ library, cell }), path, viewCount: viewCount ?? 0,
          })),
        }
      }
      if (args.action === 'list_views') {
        if (!args.library || !args.cell) throw new Error('list_views requires library and cell names')
        const result = await catalog.listViews({ ...request, library: args.library, cell: args.cell })
        return {
          total: result.views.length,
          items: result.views.slice(offset, offset + limit).map(({ library, cell, view, path }) => ({
            kind: 'view' as const, library, cell, view, label: formatClvLabel({ library, cell, view }), path,
          })),
        }
      }
      const result = await catalog.searchCatalog({ ...request, query, scopeLibrary: args.scope_library, offset, limit })
      return {
        total: result.total, indexing: result.indexing, truncated: result.truncated,
        items: result.items.map(({ kind, library, cell, view, path, group, invisible }) => ({
          kind, library, ...(cell === undefined ? {} : { cell }), ...(view === undefined ? {} : { view }),
          label: formatClvLabel({ library, cell, view }), path, group, invisible,
        })),
      }
    },
  }))
}
