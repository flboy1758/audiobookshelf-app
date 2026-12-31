import { READ_ALONG_ACTIVE_CLASS, READ_ALONG_BLOCK_CLASS } from '@/utils/readAlongController'

// Only the RGB values, because the opacity depends on the theme
const HIGHLIGHT_RGB = '255, 200, 60'

/**
 * Style rules for the text being spoken. Rules are added on top of the earlier ones, so turning the highlight off has to
 * override them.
 *
 * The background of inline text is as tall as the font, which is usually taller than the line, so the backgrounds of
 * neighboring lines would overlap. This draws a band as tall as the line instead. Its edges fade over a pixel because
 * lines can start between pixels, which would leave thin gaps.
 *
 * @param {{ isEnabled: boolean, isDark: boolean, lineSpacing: number }} options - lineSpacing is a percentage
 * @returns {Record<string, Record<string, string>>}
 */
export function getReadAlongHighlightRules({ isEnabled, isDark, lineSpacing }) {
  const lineSelector = `.${READ_ALONG_ACTIVE_CLASS}`
  const blockSelector = `.${READ_ALONG_ACTIVE_CLASS}.${READ_ALONG_BLOCK_CLASS}`
  if (!isEnabled) {
    return {
      [lineSelector]: { background: 'none!important' },
      [blockSelector]: { background: 'none!important' }
    }
  }

  const fill = `rgba(${HIGHLIGHT_RGB}, ${isDark ? 0.35 : 0.45})`
  const edge = `rgba(${HIGHLIGHT_RGB}, 0)`
  return {
    [lineSelector]: {
      background: `linear-gradient(${edge}, ${fill} 1px, ${fill} calc(100% - 1px), ${edge}) center / 100% calc(${lineSpacing / 100}em + 1px) no-repeat!important`,
      '-webkit-box-decoration-break': 'clone',
      'box-decoration-break': 'clone'
    },
    [blockSelector]: { background: `${fill}!important` }
  }
}
