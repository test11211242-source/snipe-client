import { resolve } from 'node:path'

import react from '@vitejs/plugin-react-swc'
import { defineConfig } from 'electron-vite'

import { developmentCsp } from './development-csp'

// Only scripts/build-test-channel.mjs sets it; undefined keeps the release channel.
const testOrigin = process.env['CR_TOOLS_TEST_UPDATES_ORIGIN']
const define = {
  __CR_TOOLS_TEST_UPDATES_ORIGIN__:
    testOrigin === undefined ? 'undefined' : JSON.stringify(testOrigin),
}

export default defineConfig({
  main: {
    define,
    build: {
      rollupOptions: {
        input: resolve(import.meta.dirname, 'electron/main/bootstrap.ts'),
      },
    },
  },
  preload: {
    define,
    logLevel: 'warn',
    build: {
      externalizeDeps: false,
      isolatedEntries: true,
      rollupOptions: {
        input: {
          auth: resolve(import.meta.dirname, 'electron/preload/auth.ts'),
          main: resolve(import.meta.dirname, 'electron/preload/main.ts'),
          widget: resolve(import.meta.dirname, 'electron/preload/widget.ts'),
        },
        output: {
          entryFileNames: '[name].cjs',
          format: 'cjs',
        },
      },
    },
  },
  renderer: {
    define,
    root: resolve(import.meta.dirname, 'renderer'),
    plugins: [developmentCsp(), react()],
    build: {
      rollupOptions: {
        input: {
          main: resolve(import.meta.dirname, 'renderer/index.html'),
          auth: resolve(import.meta.dirname, 'renderer/auth.html'),
          widget: resolve(import.meta.dirname, 'renderer/widget.html'),
          // Dev/test component catalog: only built with CR_TOOLS_CATALOG=1, never shipped.
          ...(process.env['CR_TOOLS_CATALOG'] === '1'
            ? { catalog: resolve(import.meta.dirname, 'renderer/catalog.html') }
            : {}),
        },
      },
    },
  },
})
