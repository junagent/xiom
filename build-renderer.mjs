// Bundles react + react-dom into one browser IIFE exposed as window.__xdhost.
import { build } from 'esbuild'
await build({
  stdin: { contents: `
    import * as React from 'react'
    import * as ReactDOM from 'react-dom/client'
    import * as JSX from 'react/jsx-runtime'
    window.__xdhost = { React, ReactDOM, JSX }
  `, resolveDir: process.cwd(), loader: 'ts' },
  bundle: true, format: 'iife', platform: 'browser', outfile: 'renderer/vendor.js', minify: true, legalComments: 'none',
})
console.log('renderer/vendor.js written')
