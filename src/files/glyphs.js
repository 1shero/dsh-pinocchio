// File-type glyphs and the small desktop shortcut icon.
export const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif']
export const VIDEO_EXT = [
  'mp4',
  'mov',
  'mkv',
  'avi',
  'webm',
  'flv',
  'wmv',
  'm4v',
  'mpg',
  'mpeg',
  '3gp',
  '3g2',
  'm2ts',
  'vob',
  'ogv',
  'rm',
  'rmvb',
  'asf',
  'f4v',
  'divx',
]
export const AUDIO_EXT = [
  'mp3',
  'wav',
  'flac',
  'm4a',
  'ogg',
  'aac',
  'oga',
  'opus',
  'wma',
  'ape',
  'alac',
  'aiff',
  'aif',
  'amr',
  'mid',
  'midi',
  'mka',
  'dsf',
  'dff',
  'ac3',
  'dts',
]
export const SUBTITLE_EXT = [
  'srt',
  'ass',
  'ssa',
  'vtt',
  'lrc',
  'sub',
  'sbv',
  'smi',
  'sami',
  'ttml',
  'dfxp',
  'scc',
  'sup',
  'idx',
]
export const ARCHIVE_EXT = ['zip', '7z', 'rar', 'tar', 'gz']
export const TEXT_EXT = [
  'txt',
  'md',
  'log',
  'json',
  'yml',
  'yaml',
  'js',
  'ts',
  'tsx',
  'py',
  'ps1',
  'css',
  'html',
  'c',
  'cpp',
  'h',
  'java',
  'go',
  'rs',
  'sql',
  'toml',
  'ini',
  'csv',
]
export const APP_EXT = ['exe', 'msi', 'bat', 'cmd']

export function glyphFor(entry) {
  if (!entry || entry.dir) return '📁'
  const name = String(entry.name || '').toLowerCase()
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1) : ''
  if (IMAGE_EXT.indexOf(ext) >= 0) return '🖼️'
  if (VIDEO_EXT.indexOf(ext) >= 0) return '🎬'
  if (AUDIO_EXT.indexOf(ext) >= 0) return '🎵'
  if (SUBTITLE_EXT.indexOf(ext) >= 0) return '💬'
  if (ARCHIVE_EXT.indexOf(ext) >= 0) return '📦'
  if (APP_EXT.indexOf(ext) >= 0) return '⚙️'
  if (TEXT_EXT.indexOf(ext) >= 0) return '📄'
  return '📄'
}

/** Desktop shortcut glyph (folder + sparkle); needs the app's h(). */
export function createDesktopIcon(h) {
  return function DesktopIcon(props) {
    const active = Boolean(props && props.active)
    const size = (props && props.size) || 16
    return h(
      'svg',
      {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        'aria-hidden': true,
        style: { display: 'block', flex: '0 0 auto', opacity: active ? 1 : 0.85 },
      },
      h('path', {
        d: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l1.6 2h7.2A1.5 1.5 0 0 1 19 8.5v9A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z',
        fill: 'currentColor',
        opacity: 0.9,
      }),
      h('path', {
        d: 'M18.4 3.2l.9 2.2 2.2.9-2.2.9-.9 2.2-.9-2.2-2.2-.9 2.2-.9z',
        fill: 'var(--dsw-alias-brand-primary)',
      }),
    )
  }
}
