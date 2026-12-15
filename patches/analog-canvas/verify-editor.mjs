import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const forbidden = /(?:^|\/)(?:office|analytics|@rich-netlist\/runtime)(?:\/|$)|(?:^|\/)(?:browser-ngspice|spice-simulation-surface|gallery-client|gallery-publish|agent-gallery-publish|gallery-publication-request|gallery-details-request|rnl-runtime|rnl-viewer|office-link|powerpoint-save|app-update|ngspice\.wasm|sw\.js|manifest\.webmanifest)(?:[/.?#-]|$)/iu;

export function checkModule(path) {
  const normalized = path.replaceAll('\\', '/');
  if (forbidden.test(normalized) || /\/hosts\/native-(?:library-dialog|project-home|file-commands)\.tsx\b/u.test(normalized))
    throw new Error(`Forbidden offline editor module or asset: ${path}`);
}

export function verifyEditor(directory) {
  const modules = JSON.parse(readFileSync(join(directory, 'novosense-modules.json'), 'utf8'));
  if (!Array.isArray(modules) || !modules.some(path => path.endsWith('/entries/novosense.tsx')) ||
      !modules.some(path => path.endsWith('/agent/use-agent-session.ts')))
    throw new Error('Missing offline editor or Agent module evidence');
  for (const id of modules) checkModule(id);
  const paths = readdirSync(directory, { recursive: true });
  for (const path of paths) {
    checkModule(path);
    if (!path.startsWith('assets/') && !['index.html', 'icon.svg', 'novosense-modules.json', 'assets'].includes(path))
      throw new Error(`Unexpected public file: ${path}`);
    if (/\.(?:html|m?js)$/u.test(path) &&
        /tokenzhang\.com|Presented by|ngspice\.wasm|\bsw\.js\b|manifest\.webmanifest|\/office\/|appsforoffice\.microsoft\.com|\/desktop\/powerpoint|\/api\/gallery\/|gallery-client|rnl-runtime|analogCanvasAgent\b/iu.test(readFileSync(join(directory, path), 'utf8')))
      throw new Error(`Forbidden online or headless reference in ${path}`);
  }
  for (const entry of ['icon.svg', 'index.html'])
    if (!paths.includes(entry)) throw new Error(`Missing ${entry}`);
  return modules;
}
