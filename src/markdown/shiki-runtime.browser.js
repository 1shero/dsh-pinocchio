/**
 * Browser runtime bridge for Shiki: delegates exclusively to `chunkLoader.loadChunk('shiki')`
 * so zero Shiki/Oniguruma bytes are bundled into `client.js` or panel chunks.
 */
export async function loadShikiRuntime(chunkLoader) {
  if (!chunkLoader || typeof chunkLoader.loadChunk !== 'function') {
    return null
  }
  return chunkLoader.loadChunk('shiki')
}
