# Novosense Design Library

Bind a Virtuoso workspace's `cds.lib` in the DSH Design Library panel. Browse design and reference libraries, expand cells and views, and cite a circuit in chat with `@clv[lib/cell/view]`.

The bundle targets DeepSeek Harness `0.2.3-alpha.3` and later compatible releases. The panel uses Better Sidebar. Node.js 20 or newer is supported by the shipped host bundle. Development uses the repository's Node.js 24 and pnpm environment.

## Build and package

```sh
pnpm install
pnpm run typecheck:host
pnpm test
pnpm run build
npm pack --dry-run
npm pack
```

Use the resulting tarball with the DSH profile's plugin manager. Install Better Sidebar for the panel. Tables in the plugin's storage domain hold workstation bindings. The plugin keeps the derived search index in a private local directory under `/tmp`.

[Plugin details](docs/DETAIL.md) · [中文说明](README_ZH.md)
