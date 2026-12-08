/**
 * Node / direct-import runtime bridge for Shiki (`build.mjs` aliases this to
 * `./shiki-runtime.browser.js` when bundling browser artifacts).
 */
export async function loadShikiRuntime(chunkLoader) {
  if (chunkLoader && typeof chunkLoader.loadChunk === 'function') {
    return chunkLoader.loadChunk('shiki')
  }
  const [{ createHighlighterCore }, { createOnigurumaEngine }] = await Promise.all([
    import('shiki/core'),
    import('@shikijs/engine-oniguruma'),
  ])
  const langLoaders = [
    () => import('shiki/langs/javascript.mjs'),
    () => import('shiki/langs/typescript.mjs'),
    () => import('shiki/langs/json.mjs'),
    () => import('shiki/langs/bash.mjs'),
    () => import('shiki/langs/python.mjs'),
    () => import('shiki/langs/markdown.mjs'),
    () => import('shiki/langs/html.mjs'),
    () => import('shiki/langs/css.mjs'),
    () => import('shiki/langs/yaml.mjs'),
    () => import('shiki/langs/diff.mjs'),
    () => import('shiki/langs/powershell.mjs'),
    () => import('shiki/langs/ini.mjs'),
    () => import('shiki/langs/java.mjs'),
    () => import('shiki/langs/c.mjs'),
    () => import('shiki/langs/cpp.mjs'),
    () => import('shiki/langs/csharp.mjs'),
    () => import('shiki/langs/go.mjs'),
    () => import('shiki/langs/rust.mjs'),
  ]
  return {
    createShikiHighlighter: () =>
      createHighlighterCore({
        themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
        langs: langLoaders.map((load) => load()),
        engine: createOnigurumaEngine(() => import('shiki/wasm')),
      }),
  }
}
