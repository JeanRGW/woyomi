import DOMPurify from 'dompurify'

/**
 * Sanitize untrusted HTML (plugin-provided synopses and chapter bodies) before it
 * is injected via `dangerouslySetInnerHTML`. Scripts, event handlers, frames,
 * forms, style attributes, classes (Tailwind UI redressing), and DOM-clobbering
 * IDs are stripped; only conservative formatting elements and safe attributes
 * survive. External links are forced to open safely (`noopener noreferrer`).
 */
const ALLOWED_TAGS = [
  'a', 'abbr', 'b', 'blockquote', 'br', 'code', 'del', 'div', 'em', 'figcaption', 'figure',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'mark', 'ol', 'p', 'pre', 'q',
  'rp', 'rt', 'ruby', 's', 'small', 'span', 'strike', 'strong', 'sub', 'sup',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul'
]

const ALLOWED_ATTR = ['alt', 'colspan', 'height', 'href', 'rel', 'rowspan', 'src', 'target', 'title', 'width']

/** Only http(s), mailto, in-document `#fragment`, relative paths, or raster data-image URIs survive. */
const ALLOWED_URI_REGEXP = /^(?:(?:https?|mailto):|#|\/(?!\/)|data:image\/(?:png|jpe?g|gif|webp);base64,)/i

let hooksRegistered = false

function ensureSanitizeHooks(): void {
  if (hooksRegistered) return
  hooksRegistered = true
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? ''
      if (/^https?:/i.test(href)) {
        node.setAttribute('target', '_blank')
        node.setAttribute('rel', 'noopener noreferrer')
      } else {
        node.removeAttribute('target')
        node.removeAttribute('rel')
      }
    }
    // Never allow data: URIs on anchor hrefs (only raster images on <img>).
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') ?? ''
      if (/^data:/i.test(href)) node.removeAttribute('href')
    }
  })
}

export function sanitizeHtml(html: string): string {
  ensureSanitizeHooks()
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOWED_URI_REGEXP,
    ALLOW_DATA_ATTR: false
  })
}
