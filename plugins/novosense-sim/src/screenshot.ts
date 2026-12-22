import { randomBytes } from 'node:crypto'
import { constants, existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { defineTool, type InferArgs, type InferValue, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { buildScrubbedEdaEnv } from './paths.ts'
import { spawnManaged } from './process.ts'
import { resolveBridgePortFromEnv } from './virtuoso-guard.ts'
import { applyManagedXAuthority, listRegisteredVirtuosoInstances, selectVirtuosoInstance } from './virtuoso-registry.ts'

const targets = ['ciw', 'current', 'schematic', 'layout', 'symbol', 'maestro', 'viva']
const virtuosoRegions = ['entire_design', 'visible_area', 'window']
const parameters = {
  source: { type: 'string', required: true, enum: ['svg', 'virtuoso', 'window', 'screen'], description: '截图来源，svg 渲染本地 SVG，virtuoso 截取 Virtuoso 窗口，window 截取指定 X11 窗口，screen 截取整屏。' },
  svg_path: { type: 'string', description: 'source 为 svg 时必填，指定工作区或个人仿真热盘内的 .svg 文件。' },
  width: { type: 'integer', description: 'SVG 输出宽度（像素），只指定一边时按比例计算另一边。' },
  height: { type: 'integer', description: 'SVG 输出高度（像素），指定两边时等比居中。' },
  scale: { type: 'number', description: 'SVG 缩放倍数，默认 1。缩放后单边最多 16384 像素，总计最多 3200 万像素。' },
  background: { type: 'string', description: 'SVG 背景色：white（默认）、black 或 #RGB / #RRGGBB。' },
  target: { oneOf: [{ type: 'string', enum: targets }, { type: 'integer' }], description: 'Virtuoso 目标窗口，默认 ciw，也可指定非负整数窗口号。' },
  region: { type: 'string', enum: virtuosoRegions, description: '仅 source="virtuoso" 适用：设计窗口默认离屏导出完整设计（entire_design）；visible_area 仅导出当前缩放视野；window 截取含工具栏的完整窗口。非设计窗口默认截取窗口。' },
  instance_id: { type: 'string', description: 'source 为 virtuoso 时沿用已选定的 instance_id。' },
  window_title: { type: 'string', description: 'source 为 window 时，与 window_id 二选一。按标题子串匹配，忽略大小写。' },
  window_id: { oneOf: [{ type: 'string' }, { type: 'integer' }], description: 'X11 窗口 ID，支持十进制或 0x 开头的十六进制，与 window_title 二选一。' },
  display: { type: 'string', description: 'window / screen 使用的本机 X11 显示器，如 :0，默认 $DISPLAY。' },
  output_path: { type: 'string', description: 'PNG 输出路径；相对路径限工作区，绝对路径限工作区或个人仿真热盘。默认写入热盘的 screenshots/。' },
  attach_image: { type: 'boolean', description: '默认在模型支持时附图；设为 false 仅保存文件。' },
} as const

const dimensions = { width: { type: 'integer', required: true }, height: { type: 'integer', required: true } } as const
const imageSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', required: true, enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] },
    bytes: { type: 'integer', required: true }, ...dimensions, name: { type: 'string' },
    originalDimensions: { type: 'object', additionalProperties: false, properties: dimensions },
  },
} as const

type CaptureArgs = InferArgs<typeof parameters>
type ImageRef = InferValue<typeof imageSchema>
interface CaptureOptions {
  userSimDir: string
  getWorkspaceDir(sessionId: string, session?: { id: string }): string
  getSessionInstanceIds?: (sessionId: string, session?: { id: string }) => readonly string[]
  env?: NodeJS.ProcessEnv
  svgLibrary?: string
}

interface CaptureContext {
  get(name: 'llm'): { resolveModelInfo(provider: string, model: string, signal: AbortSignal): Promise<{ inputModalities?: readonly string[] }> } | undefined
  get(name: 'attachments'): { saveImage(input: { data: Buffer; mediaType: 'image/png'; name: string }): Promise<ImageRef> } | undefined
}

class CaptureError extends Error {
  constructor(readonly code: string, message: string, readonly titles?: string[]) {
    super(message)
  }
}

function within(root: string, path: string): boolean {
  const suffix = relative(root, path)
  return suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix)
}

async function stageSvg(args: CaptureArgs, workspace: string, sim: string, temp: string, signal: AbortSignal) {
  if (!args.svg_path?.trim()) throw new CaptureError('INVALID_ARGUMENT', 'svg 需要 svg_path。')
  const check = (path: string) => {
    if (![workspace, sim].some(root => within(root, path)) || extname(path).toLowerCase() !== '.svg') {
      throw new CaptureError('INVALID_PATH', '只允许读取工作区或个人仿真热盘内的 .svg 文件。')
    }
    return path
  }
  const requested = check(resolve(workspace, args.svg_path))
  const path = check(await realpath(requested))
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (await realpath(`/proc/self/fd/${handle.fd}`) !== path || !stat.isFile() || stat.size > 32 * 1024 * 1024) {
      throw new CaptureError('INVALID_PATH', '需要路径稳定且不超过 32 MiB 的普通 SVG 文件。')
    }
    await writeFile(join(temp, 'input.svg'), await handle.readFile({ signal }), { mode: 0o600, signal })
  } finally {
    await handle.close()
  }
}

function outputLocation(args: CaptureArgs, workspace: string, sim: string) {
  const raw = args.output_path ?? join(sim, 'screenshots', `${args.source}-${Date.now()}-${randomBytes(6).toString('hex')}.png`)
  const path = resolve(workspace, raw)
  const root = (isAbsolute(raw) ? [sim, workspace] : [workspace]).find(dir => within(dir, dirname(path)))
  if (!root || extname(path).toLowerCase() !== '.png') {
    throw new CaptureError('INVALID_PATH', 'output_path 必须是工作区或个人仿真热盘内的 .png 文件，相对路径不能离开工作区。')
  }
  return { root, path }
}

async function publishPng(root: string, path: string, data: Buffer, signal: AbortSignal) {
  const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY
  let directory = await open(root, flags)
  try {
    for (const part of relative(root, dirname(path)).split(sep).filter(Boolean)) {
      const child = `/proc/self/fd/${directory.fd}/${part}`
      try {
        await mkdir(child, { mode: 0o700 })
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      }
      const previous = directory
      directory = await open(child, flags).catch(error => {
        if (error.code === 'ENOTDIR' || error.code === 'ELOOP') {
          throw new CaptureError('INVALID_PATH', '截图父路径必须是实际目录，不能包含符号链接。')
        }
        throw error
      })
      await previous.close()
    }
    const parent = `/proc/self/fd/${directory.fd}`
    const destination = join(parent, basename(path))
    const existing = await lstat(destination).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (await realpath(parent) !== dirname(path) || (existing && !existing.isFile())) {
      throw new CaptureError('INVALID_PATH', '输出路径已变化或目标不是普通文件。')
    }
    const stage = join(parent, `.capture-${randomBytes(12).toString('hex')}.tmp`)
    const handle = await open(stage, 'wx', 0o600)
    try {
      await handle.writeFile(data, { signal })
      signal.throwIfAborted()
      await rename(stage, destination)
    } finally {
      await handle.close()
      await rm(stage, { force: true })
    }
  } finally {
    await directory.close()
  }
}

const pythonPrelude = String.raw`
import ctypes as ct, json, os, sys
from ctypes import c_void_p as ptr, c_char_p as string, c_int as integer, c_uint as uint, c_ulong as ulong, c_double as double, byref, POINTER
from pathlib import Path

options = json.loads(sys.argv[1])
output = Path.cwd() / 'capture.png'

def fail(code, message, **details):
    print(json.dumps(dict(code=code, error=str(message)[:500], **details), ensure_ascii=False))
    sys.exit(1)

def bind(library, name, result, *types):
    function = getattr(library, name)
    function.argtypes, function.restype = types, result
    return function

def check_size(width, height):
    if min(width, height) < 1 or max(width, height) > 16384 or width * height > 32000000:
        fail('INVALID_SIZE', '截图尺寸超限：单边应为 1–16384 像素，最多 3200 万像素。')
`

const svgRenderer = String.raw`
def viewport(natural_width, natural_height):
    if min(natural_width, natural_height) <= 0:
        fail('INVALID_SVG', '无法解析 SVG 的固有尺寸。')
    width, height, scale = options.get('width'), options.get('height'), options.get('scale', 1)
    ratio = natural_width / natural_height
    width = width or (height * ratio if height else natural_width)
    height = height or width / ratio
    width, height = round(width * scale), round(height * scale)
    check_size(width, height)
    return width, height

def prepare_firefox(data):
    import base64, re, xml.etree.ElementTree as xml
    root = xml.fromstring(data)
    if root.tag.split('}')[-1] != 'svg':
        fail('INVALID_SVG', '文件根元素不是 SVG。')
    box = [float(value) for value in re.split(r'[\s,]+', root.get('viewBox', '0 0 300 150').strip())]
    units = {'': 1, 'px': 1, 'pt': 96/72, 'pc': 16, 'mm': 96/25.4, 'cm': 96/2.54, 'in': 96}
    def length(key, default):
        match = re.fullmatch(r'([0-9.]+)([a-z]*)', root.get(key, '').strip())
        return float(match[1]) * units[match[2]] if match and match[2] in units else default
    natural_width, natural_height = length('width', box[2]), length('height', box[3])
    width, height = viewport(natural_width, natural_height)
    encoded = base64.b64encode(data).decode('ascii')
    Path('preview.svg').write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{width}" height="{height}">'
        f'<rect width="100%" height="100%" fill="{options["background"]}"/>'
        f'<image width="100%" height="100%" xlink:href="data:image/svg+xml;base64,{encoded}"/></svg>')
    print(json.dumps(dict(firefox=True, width=width, height=height)))

def render():
    data = Path('input.svg').read_bytes()
    try:
        croco = Path(options['library']).parent / 'libcroco-0.6.so.3'
        if croco.is_file():
            ct.CDLL(str(croco), mode=ct.RTLD_GLOBAL)
        rsvg = ct.CDLL(options['library'])
        cairo = ct.CDLL('/lib64/libcairo.so.2')
    except OSError:
        return prepare_firefox(data)
    handle = bind(rsvg, 'rsvg_handle_new_from_data', ptr, string, ct.c_size_t, ptr)(data, len(data), None)
    if not handle:
        fail('INVALID_SVG', '无法解析 SVG，请检查文件格式。')
    class Dimensions(ct.Structure):
        _fields_ = [('width', integer), ('height', integer), ('em', double), ('ex', double)]
    size = Dimensions()
    bind(rsvg, 'rsvg_handle_set_dpi', None, ptr, double)(handle, 96)
    bind(rsvg, 'rsvg_handle_get_dimensions', None, ptr, ptr)(handle, byref(size))
    width, height = viewport(size.width, size.height)
    surface = bind(cairo, 'cairo_image_surface_create', ptr, integer, integer, integer)(0, width, height)
    context = bind(cairo, 'cairo_create', ptr, ptr)(surface)
    color = bytes.fromhex(options['background'][1:])
    bind(cairo, 'cairo_set_source_rgb', None, ptr, double, double, double)(context, *[channel/255 for channel in color])
    bind(cairo, 'cairo_paint', None, ptr)(context)
    factor = min(width / size.width, height / size.height)
    bind(cairo, 'cairo_translate', None, ptr, double, double)(context, (width-size.width*factor)/2, (height-size.height*factor)/2)
    bind(cairo, 'cairo_scale', None, ptr, double, double)(context, factor, factor)
    if not bind(rsvg, 'rsvg_handle_render_cairo', integer, ptr, ptr)(handle, context):
        fail('INVALID_SVG', 'SVG 渲染失败。')
    if bind(cairo, 'cairo_surface_write_to_png', integer, ptr, string)(surface, os.fsencode(output)):
        fail('RENDER_FAILED', '无法生成 PNG。')

try:
    render()
except Exception as error:
    fail('INVALID_SVG', error)
`

const desktopRenderer = String.raw`
class WindowAttributes(ct.Structure):
    _fields_ = [(key, integer) for key in ('x', 'y', 'width', 'height', 'border', 'depth')] + [
        ('visual', ptr), ('root', ulong), ('class_', integer), ('bit_gravity', integer),
        ('win_gravity', integer), ('backing_store', integer), ('planes', ulong), ('pixel', ulong),
        ('save_under', integer), ('colormap', ulong), ('map_installed', integer), ('map_state', integer),
        ('all_events', ct.c_long), ('your_events', ct.c_long), ('no_propagate', ct.c_long),
        ('override_redirect', integer), ('screen', ptr)]

class XImage(ct.Structure):
    _fields_ = [('width', integer), ('height', integer), ('xoffset', integer), ('format', integer), ('data', ptr),
        ('byte_order', integer), ('bitmap_unit', integer), ('bitmap_bit_order', integer), ('bitmap_pad', integer),
        ('depth', integer), ('stride', integer), ('bits', integer), ('red', ulong), ('green', ulong), ('blue', ulong)]

def capture_x11(titles, window_id=None):
    from PIL import Image
    xlib = ct.CDLL('libX11.so.6')
    def xcall(name, result, *types):
        return bind(xlib, name, result, ptr, *types)
    display = bind(xlib, 'XOpenDisplay', ptr, string)(None)
    if not display:
        fail('DISPLAY_UNAVAILABLE', '无法打开 X11 显示器 ' + os.environ.get('DISPLAY', '（未设置 DISPLAY）'))
    handler = ct.CFUNCTYPE(integer, ptr, ptr)(lambda connection, event: 0)
    bind(xlib, 'XSetErrorHandler', ptr, ptr)(handler)
    root = xcall('XDefaultRootWindow', ulong)(display)
    free = bind(xlib, 'XFree', integer, ptr)
    query = xcall('XQueryTree', integer, ulong, ptr, ptr, ptr, ptr)
    attributes = xcall('XGetWindowAttributes', integer, ulong, ptr)
    atom = xcall('XInternAtom', ulong, string, integer)
    names = [atom(display, key, 1) for key in (b'_NET_WM_NAME', b'WM_NAME')]
    get_property = xcall('XGetWindowProperty', integer, ulong, ulong, ct.c_long, ct.c_long, integer, ulong, ptr, ptr, ptr, ptr, ptr)

    def window_name(window):
        for key in names:
            if not key:
                continue
            actual, fmt, count, remaining, data = ulong(), integer(), ulong(), ulong(), ptr()
            status = get_property(display, window, key, 0, 256, 0, 0, byref(actual), byref(fmt), byref(count), byref(remaining), byref(data))
            if data:
                try:
                    if not status and fmt.value == 8 and count.value:
                        return ct.string_at(data, count.value).decode('utf-8', 'replace').strip('\0')
                finally:
                    free(data)
        return ''

    def find_window():
        visible, stack = [], [(root, False)]
        for _ in range(8192):
            if not stack:
                break
            window, named_parent = stack.pop()
            if window != root:
                info = WindowAttributes()
                if not attributes(display, window, byref(info)) or info.map_state != 2 or info.class_ != 1:
                    continue
                name = window_name(window)
                if name and not named_parent and len(visible) < 20:
                    visible.append(name[:160])
                if window == window_id or any(title.casefold() in name.casefold() for title in titles):
                    return window
                named_parent = named_parent or bool(name)
            parent, tree_root, children, count = ulong(), ulong(), POINTER(ulong)(), uint()
            if query(display, window, byref(tree_root), byref(parent), byref(children), byref(count)) and children:
                stack.extend((child, named_parent) for child in children[:count.value])
                free(children)
        fail('WINDOW_NOT_FOUND', '未找到匹配的可见 X11 窗口，请核对标题或窗口 ID。', titles=visible)

    try:
        window = find_window() if titles or window_id else root
        geometry = xcall('XGetGeometry', integer, ulong, ptr, ptr, ptr, ptr, ptr, ptr, ptr)
        parent, left, top, width, height, border, depth = ulong(), integer(), integer(), uint(), uint(), uint(), uint()
        if not geometry(display, window, byref(parent), byref(left), byref(top), byref(width), byref(height), byref(border), byref(depth)):
            fail('WINDOW_UNAVAILABLE', '窗口已关闭或无法读取尺寸。')
        check_size(width.value, height.value)
        get_image = xcall('XGetImage', POINTER(XImage), ulong, integer, integer, uint, uint, ulong, integer)
        image = get_image(display, window, 0, 0, width.value, height.value, ulong(-1), 2)
        if not image:
            fail('WINDOW_UNAVAILABLE', '无法读取窗口像素，请确认窗口可见且未超出屏幕。')
        try:
            frame = image.contents
            raw = {(32, 0xff0000): 'BGRX', (24, 0xff0000): 'BGR', (32, 0xff): 'RGBX',
                   (24, 0xff): 'RGB', (16, 0xf800): 'BGR;16'}.get((frame.bits, frame.red))
            if not raw or frame.byte_order != 0:
                fail('PIXEL_FORMAT', '不支持此 X11 像素格式。')
            pixels = ct.string_at(frame.data, frame.stride * frame.height)
            Image.frombytes('RGB', (frame.width, frame.height), pixels, 'raw', raw, frame.stride, 1).save(output)
        finally:
            bind(xlib, 'XDestroyImage', integer, ptr)(image)
    finally:
        xcall('XCloseDisplay', integer)(display)

def capture_virtuoso():
    target = options['target']
    region = options.get('region') or 'auto'
    if target == 'viva':
        return capture_x11(['viva', 'visualization & analysis', 'visualization and analysis', 'waveform'])
    import inspect, time
    from virtuoso_bridge import VirtuosoClient
    from virtuoso_bridge.models import ExecutionStatus
    client = VirtuosoClient.local(host='127.0.0.1', port=options['port'], timeout=20)
    if options.get('pid'):
        capabilities = client._ensure_daemon_capabilities(time.monotonic() + 5)
        if capabilities.get('virtuoso_pid') not in (None, options['pid']):
            fail('INSTANCE_MISMATCH', 'Bridge 进程与所选实例不一致，请重新选择实例。')
    try:
        sig = inspect.signature(client.screenshot)
        has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values())
        accepts_region = has_var_kw or 'region' in sig.parameters
        accepts_max_dim = has_var_kw or 'max_dimension' in sig.parameters
    except (TypeError, ValueError):
        accepts_region = False
        accepts_max_dim = False
    if not accepts_region and region in ('entire_design', 'visible_area'):
        fail('UNSUPPORTED_REGION', f'当前 virtuoso_bridge 版本不支持显式 region={region}，请改用 region="window" 或更新底座。')
    shot_kwargs = {'target': target}
    if accepts_region:
        shot_kwargs['region'] = region
    if accepts_max_dim:
        shot_kwargs['max_dimension'] = 1600
    result = client.screenshot(output, **shot_kwargs)
    if result.status != ExecutionStatus.SUCCESS:
        message = '; '.join(map(str, result.errors or [])) or result.output or 'Virtuoso 截图失败。'
        if target == 'maestro' and region in ('auto', 'window') and 'window not found' in message.lower():
            return capture_x11(['maestro', 'ade explorer', 'ade assembler'])
        fail('BRIDGE_ERROR', message)
    meta = getattr(result, 'metadata', None) or {}
    if meta.get('capture_mode'):
        print(json.dumps({'capture_mode': meta.get('capture_mode'), 'degraded': bool(meta.get('degraded'))}))

try:
    if options['source'] == 'virtuoso':
        capture_virtuoso()
    else:
        capture_x11(options.get('titles', []), options.get('window_id'))
except Exception as error:
    fail('CAPTURE_FAILED', error)
`

function invalid(message: string): never {
  throw new CaptureError('INVALID_ARGUMENT', message)
}

function resolveVirtuoso(
  args: CaptureArgs,
  workspaceDir: string,
  env: NodeJS.ProcessEnv,
  sessionInstanceIds: readonly string[],
) {
  const target = args.target ?? 'ciw'
  if (typeof target === 'number' ? !Number.isSafeInteger(target) || target < 0 : !targets.includes(target)) {
    invalid('target 应为 Virtuoso 视图名或非负整数窗口号。')
  }
  const region = args.region
  if (region !== undefined && !virtuosoRegions.includes(region)) {
    invalid('region 应为 entire_design、visible_area 或 window。')
  }
  if (target === 'viva' && region !== undefined && region !== 'window') {
    invalid('ViVA 波形窗口仅支持窗口截图，不支持 entire_design 或 visible_area。')
  }
  if (args.instance_id !== undefined && !args.instance_id.trim()) invalid('instance_id 不能为空。')
  const forcedRaw = env.RB_PORT_OVERRIDE
    && (env.NOVOSENSE_BRIDGE_PORT_SOURCE !== 'derived' || env.RB_PORT_OVERRIDE !== env.NOVOSENSE_BRIDGE_PORT)
    ? env.RB_PORT_OVERRIDE
    : undefined
  const local = ['localhost', '127.0.0.1', '::1'].includes(env.VB_DAEMON_HOST || env.VB_REMOTE_HOST || 'localhost')
  if (!local) throw new CaptureError('INSTANCE_UNAVAILABLE', '离线截图只支持本机 Virtuoso 实例。')
  const registered = listRegisteredVirtuosoInstances({ env })
  const ownedIds = new Set(sessionInstanceIds)

  if (args.instance_id !== undefined) {
    const requestedId = args.instance_id.trim()
    const selection = selectVirtuosoInstance(registered, { instanceId: requestedId })
    const instance = selection.instance
    if (!instance) {
      throw new CaptureError('INSTANCE_UNAVAILABLE', `无法找到运行中的 Virtuoso 实例 ${requestedId}，请调用 virtuoso_list_instances 并指定正确的 instance_id。`)
    }
    if (instance.kind === 'managed_xvfb' && !ownedIds.has(instance.instance_id)) {
      throw new CaptureError('INSTANCE_UNAVAILABLE', `托管 Virtuoso 实例 ${instance.instance_id} 未由当前会话租用，已拒绝跨会话截图。`)
    }
    if (forcedRaw && instance.kind === 'gui' && Number(forcedRaw) !== instance.port) {
      throw new CaptureError('INSTANCE_UNAVAILABLE', `显式指定的 instance_id（${instance.instance_id}，端口 ${instance.port}）与环境变量 RB_PORT_OVERRIDE=${forcedRaw} 冲突，已拒绝静默切换。`)
    }
    env.DISPLAY = instance.display
    env.RB_IDENTITY_PATH = instance.identity_path
    applyManagedXAuthority(env, instance)
    env.RB_VIRTUOSO_PID = String(instance.pid)
    env.VB_LOCAL_PORT = env.VB_REMOTE_PORT = env.RB_PORT = env.RB_PORT_OVERRIDE = env.NOVOSENSE_BRIDGE_PORT = String(instance.port)
    return { source: args.source, target, region: region ?? 'auto', port: instance.port, pid: instance.pid }
  }

  if (forcedRaw) {
    const port = resolveBridgePortFromEnv(env)
    const managedOnPort = registered.find(record => record.kind === 'managed_xvfb' && record.port === port)
    if (managedOnPort && !ownedIds.has(managedOnPort.instance_id)) {
      throw new CaptureError('INSTANCE_UNAVAILABLE', `端口 ${port} 对应的托管 Virtuoso 实例 ${managedOnPort.instance_id} 未由当前会话租用，已拒绝跨会话截图。`)
    }
    env.VB_LOCAL_PORT = env.VB_REMOTE_PORT = env.RB_PORT = env.RB_PORT_OVERRIDE = env.NOVOSENSE_BRIDGE_PORT = String(port)
    return { source: args.source, target, region: region ?? 'auto', port, pid: undefined }
  }

  // Without an explicit instance_id, restrict strictly to managed_xvfb workers leased by this session.
  // Never silently fall back to an unsolicited desktop GUI or a cross-session managed worker.
  const owned = ownedIds.size > 0
    ? registered.filter(record => record.kind === 'managed_xvfb' && ownedIds.has(record.instance_id))
    : []
  if (owned.length === 0) {
    throw new CaptureError(
      'INSTANCE_UNAVAILABLE',
      '未指定 instance_id 且当前会话未持有托管 Virtuoso 实例。为避免打扰用户桌面 GUI 或跨会话串扰，请先调用 virtuoso_ensure_session，或调用 virtuoso_list_instances 后显式指定 instance_id。',
    )
  }
  const selection = selectVirtuosoInstance(owned, { workspaceDir })
  const instance = selection.instance ?? (owned.length === 1 ? owned[0] : undefined)
  if (!instance) {
    throw new CaptureError('INSTANCE_UNAVAILABLE', '当前会话持有多个托管 Virtuoso 实例，请显式指定 instance_id。')
  }
  env.DISPLAY = instance.display
  env.RB_IDENTITY_PATH = instance.identity_path
  applyManagedXAuthority(env, instance)
  env.RB_VIRTUOSO_PID = String(instance.pid)
  env.VB_LOCAL_PORT = env.VB_REMOTE_PORT = env.RB_PORT = env.RB_PORT_OVERRIDE = env.NOVOSENSE_BRIDGE_PORT = String(instance.port)
  return { source: args.source, target, region: region ?? 'auto', port: instance.port, pid: instance.pid }
}

function resolveSvgLibrary(env: NodeJS.ProcessEnv, explicit?: string): string {
  if (explicit) return explicit
  const base = env.NOVOSENSE_BASE_DIR?.trim()
  if (base) {
    const bundled = join(base, 'runtime/rsvg/lib64/librsvg-2.so.2')
    if (existsSync(bundled)) return bundled
  }
  return '/lib64/librsvg-2.so.2'
}

function xmlEscape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
}

function renderOptions(
  args: CaptureArgs,
  workspace: string,
  env: NodeJS.ProcessEnv,
  sessionInstanceIds: readonly string[],
  library = resolveSvgLibrary(env),
) {
  const groups = {
    svg: [args.svg_path, args.width, args.height, args.scale, args.background],
    virtuoso: [args.target, args.instance_id, args.region], window: [args.window_title, args.window_id], screen: [],
  }
  for (const [source, values] of Object.entries(groups)) {
    if (source !== args.source && values.some(value => value !== undefined)) invalid(`当前来源不能使用 ${source} 专用参数。`)
  }
  if (args.display !== undefined) {
    if (!['window', 'screen'].includes(args.source) || !/^(?:unix\/?|localhost|127\.0\.0\.1)?:\d{1,5}(?:\.\d{1,3})?$/.test(args.display)) {
      invalid('display 仅供 window 或 screen 指定本机 X11 显示器，例如 :0。')
    }
    env.DISPLAY = args.display
    const localDisplay = args.display.replace(/\.\d+$/, '')
    const managed = listRegisteredVirtuosoInstances({ env, pruneStale: false })
      .find(record => record.kind === 'managed_xvfb' && record.display === localDisplay)
    if (managed) {
      if (!new Set(sessionInstanceIds).has(managed.instance_id)) {
        throw new CaptureError('INSTANCE_UNAVAILABLE', `显示器 ${args.display} 属于其他会话的托管 Virtuoso 实例（${managed.instance_id}），已拒绝跨会话截图。`)
      }
      applyManagedXAuthority(env, managed)
    }
  }
  if (args.source === 'svg') {
    const { width, height, scale } = args
    if ([width, height].some(value => value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
      || (scale !== undefined && (!Number.isFinite(scale) || scale <= 0))) invalid('width、height 必须为正整数，scale 必须为正数。')
    let background = (args.background ?? 'white').toLowerCase()
    if (background === 'white') background = '#ffffff'
    if (background === 'black') background = '#000000'
    if (/^#[\da-f]{3}$/.test(background)) background = background.replace(/[\da-f]/g, '$&$&')
    if (!/^#[\da-f]{6}$/.test(background)) invalid('background 应为 white、black、#RGB 或 #RRGGBB。')
    return { width, height, scale, background, library }
  }
  if (args.source === 'virtuoso') return resolveVirtuoso(args, workspace, env, sessionInstanceIds)
  if (args.source === 'screen') return { source: args.source }
  if (args.source !== 'window') invalid('未知截图来源。')
  if ((args.window_title === undefined) === (args.window_id === undefined)) invalid('window_title 与 window_id 必须且只能指定一个。')
  if (args.window_title !== undefined) {
    const title = args.window_title.trim()
    if (!title || title.length > 512) invalid('窗口标题长度应为 1–512。')
    return { source: args.source, titles: [title] }
  }
  const id = Number(args.window_id)
  if (!/^(?:\d+|0x[\da-f]+)$/i.test(String(args.window_id)) || !Number.isInteger(id) || id < 1 || id > 0xffffffff) {
    invalid('window_id 应为十进制或 0x 十六进制 X11 窗口号。')
  }
  return { source: args.source, window_id: id }
}

async function renderScreenshot(
  args: CaptureArgs,
  workspace: string,
  sim: string,
  options: CaptureOptions,
  sessionInstanceIds: readonly string[],
  signal: AbortSignal,
) {
  const env = buildScrubbedEdaEnv(options.env)
  delete env.LD_LIBRARY_PATH
  delete env.LD_PRELOAD
  const config = renderOptions(args, workspace, env, sessionInstanceIds, options.svgLibrary)
  const base = env.NOVOSENSE_BASE_DIR
  const python = base ? join(base, 'runtime/python/bin/python3.11') : 'python3.11'
  const temp = await mkdtemp('/tmp/novosense-capture-')
  const output = join(temp, 'capture.png')
  const deadline = performance.now() + 30_000
  const run = async (command: string, argv: string[]) => {
    signal.throwIfAborted()
    const child = await spawnManaged(command, argv, {
      cwd: temp, env, signal, maxWallTimeoutMs: Math.max(1, deadline - performance.now()), pollIntervalMs: 100,
    }).promise
    signal.throwIfAborted()
    if (child.stopReason) throw new CaptureError('TIMEOUT', '截图已超时（30 秒）。')
    const line = child.stdoutTail.trim().split('\n').at(-1)
    const report: unknown = command === python && line?.startsWith('{') ? JSON.parse(line) : null
    if (child.exitCode !== 0) {
      if (report && typeof report === 'object' && 'code' in report && 'error' in report) {
        const titles = 'titles' in report && Array.isArray(report.titles) ? report.titles.slice(0, 20).map(String) : undefined
        throw new CaptureError(String(report.code), String(report.error), titles)
      }
      throw new CaptureError('CAPTURE_FAILED', child.stderrTail.trim().slice(-500) || `截图进程异常退出：${child.exitSignal ?? child.exitCode}`)
    }
    return report
  }
  try {
    const svg = args.source === 'svg'
    if (svg) {
      await stageSvg(args, workspace, sim, temp, signal)
      if (!env.FONTCONFIG_FILE && base) {
        const bundledFonts = join(base, 'runtime/fonts')
        if (existsSync(bundledFonts)) {
          const fcCache = join(temp, 'fc-cache')
          await mkdir(fcCache, { mode: 0o700 })
          const fcFile = join(temp, 'fonts.conf')
          await writeFile(fcFile, [
            '<?xml version="1.0"?>',
            '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">',
            '<fontconfig>',
            `  <dir>${xmlEscape(bundledFonts)}</dir>`,
            `  <cachedir>${xmlEscape(fcCache)}</cachedir>`,
            '  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>',
            '</fontconfig>',
          ].join('\n'))
          env.FONTCONFIG_FILE = fcFile
        }
      }
    }
    const report = await run(python, ['-I', '-B', '-c', pythonPrelude + (svg ? svgRenderer : desktopRenderer), JSON.stringify(config)])
    if (svg && report && typeof report === 'object' && 'firefox' in report && 'width' in report && 'height' in report) {
      if (!base) throw new CaptureError('MISSING_RUNTIME', '缺少 SVG 渲染库，且未设置 NOVOSENSE_BASE_DIR。')
      const profile = join(temp, 'profile')
      await mkdir(profile, { mode: 0o700 })
      await writeFile(join(profile, 'user.js'), [
        'user_pref("javascript.enabled", false);', 'user_pref("network.http.speculative-parallel-limit", 0);',
        'user_pref("network.captive-portal-service.enabled", false);', 'user_pref("network.connectivity-service.enabled", false);',
        'user_pref("network.proxy.type", 1);', 'user_pref("network.proxy.http", "127.0.0.1");',
        'user_pref("network.proxy.http_port", 1);', 'user_pref("network.proxy.share_proxy_settings", true);',
      ].join('\n'))
      delete env.DISPLAY
      delete env.WAYLAND_DISPLAY
      env.HOME = env.TMPDIR = temp
      await run(join(base, 'runtime/firefox/firefox'), [
        '--headless', '--no-remote', '--profile', profile, `--window-size=${report.width},${report.height}`,
        '--screenshot', output, pathToFileURL(join(temp, 'preview.svg')).href,
      ])
    }
    const data = await readFile(output, { signal })
    if (data.length < 33 || !data.subarray(0, 16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'))
      || !data.readUInt32BE(16) || !data.readUInt32BE(20)) throw new CaptureError('INVALID_PNG', '未生成有效的 PNG 截图。')
    const captureMode = report && typeof report === 'object' && 'capture_mode' in report && typeof report.capture_mode === 'string'
      ? report.capture_mode
      : undefined
    const degraded = Boolean(report && typeof report === 'object' && 'degraded' in report && report.degraded)
    return { data, captureMode, degraded }
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 3 })
  }
}

const textOnlyNote = '当前模型不支持图片输入，截图已保存至本地文件，可供用户查看或在切换多模态模型后用 read_image 查看'

async function attach(ctx: CaptureContext, exec: ToolRunContext, path: string, data: Buffer) {
  try {
    const routed = exec.agent?.session.requestHeader?.()?.config
    const provider = routed?.provider ?? exec.agent?.options?.provider
    const model = routed?.model ?? exec.agent?.options?.model
    const llm = ctx.get('llm')
    const attachments = ctx.get('attachments')
    if (provider && model && llm && attachments?.saveImage) {
      const active = await llm.resolveModelInfo(provider, model, exec.signal)
      exec.signal.throwIfAborted()
      if (active.inputModalities?.includes('image')) {
        const ref = await attachments.saveImage({ data, mediaType: 'image/png', name: basename(path) })
        const image = {
          attachmentId: ref.attachmentId, mediaType: ref.mediaType, bytes: ref.bytes, width: ref.width, height: ref.height,
          ...(ref.name === undefined ? {} : { name: ref.name }),
          ...(ref.originalDimensions === undefined ? {} : { originalDimensions: { ...ref.originalDimensions } }),
        }
        return { imageAttached: true, image }
      }
    }
    return { imageAttached: false, note: textOnlyNote }
  } catch (error) {
    exec.signal.throwIfAborted()
    return { imageAttached: false, note: `截图已保存至本地，但未能附图：${error instanceof Error ? error.name : '附件服务不可用'}。可稍后用 read_image 查看。` }
  }
}

export function createScreenshotTool(ctx: CaptureContext, options: CaptureOptions): ToolDefinition {
  return defineTool({
    name: 'capture_screenshot',
    description: '离线渲染本地 SVG，或截取 Virtuoso、可见 X11 窗口及桌面。保存 PNG 并返回路径和尺寸，支持图片输入时直接附图。',
    parameters,
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true }, source: { type: 'string', required: true }, path: { type: 'string' },
          width: { type: 'integer' }, height: { type: 'integer' }, bytes: { type: 'integer' },
          imageAttached: { type: 'boolean', required: true }, image: imageSchema, note: { type: 'string' },
          captureMode: { type: 'string' }, degraded: { type: 'boolean' },
          code: { type: 'string' }, error: { type: 'string' }, titles: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, { image, ...metadata }) {
        const text = JSON.stringify(metadata)
        if (!image) return [{ type: 'text', text }]
        return [{ type: 'text', text }, { type: 'image', attachment: image }]
      },
      presentationMeta: (_args, value) => value.path ? { path: value.path } : null,
    },
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const source = args.source
      try {
        const session = exec.agent?.session
        const sessionId = session?.id ?? 'default'
        const workspace = await realpath(options.getWorkspaceDir(sessionId, session))
        const sim = await realpath(options.userSimDir)
        if (sim !== resolve(options.userSimDir)) throw new CaptureError('INVALID_PATH', '仿真热盘根目录已被替换。')
        const { root, path } = outputLocation(args, workspace, sim)
        const sessionInstanceIds = options.getSessionInstanceIds?.(sessionId, session) ?? []
        const { data, captureMode, degraded } = await renderScreenshot(args, workspace, sim, options, sessionInstanceIds, exec.signal)
        await publishPng(root, path, data, exec.signal)
        exec.signal.throwIfAborted()
        const attachment = args.attach_image === false ? { imageAttached: false } : await attach(ctx, exec, path, data)
        exec.signal.throwIfAborted()
        const degradedNote = degraded ? '设计离屏导出未能生效，已降级为窗口/画布截图。' : undefined
        const attachNote = 'note' in attachment ? attachment.note : undefined
        const mergedNote = [attachNote, degradedNote].filter(Boolean).join(' ') || undefined
        return {
          ok: true,
          path,
          source,
          width: data.readUInt32BE(16),
          height: data.readUInt32BE(20),
          bytes: data.length,
          ...(captureMode ? { captureMode } : {}),
          ...(degraded ? { degraded: true } : {}),
          ...attachment,
          ...(mergedNote ? { note: mergedNote } : {}),
        }
      } catch (error) {
        exec.signal.throwIfAborted()
        const code = error instanceof CaptureError ? error.code : 'CAPTURE_FAILED'
        const titles = error instanceof CaptureError ? error.titles : undefined
        return { ok: false, source, imageAttached: false, code, error: String(error instanceof Error ? error.message : error).slice(0, 500), ...(titles ? { titles } : {}) }
      }
    },
  })
}
