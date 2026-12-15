// The Node and Chromium inside the pinned Electron (test/targets.spec.ts checks them), so Vite
// neither lowers syntax they run natively nor emits any they lack.
export const nodeTarget = 'node24';
export const chromeTarget = 'chrome156';
