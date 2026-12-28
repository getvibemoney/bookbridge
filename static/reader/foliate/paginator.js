const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

const debounce = (f, wait, immediate) => {
    let timeout
    return (...args) => {
        const later = () => {
            timeout = null
            if (!immediate) f(...args)
        }
        const callNow = immediate && !timeout
        if (timeout) clearTimeout(timeout)
        timeout = setTimeout(later, wait)
        if (callNow) f(...args)
    }
}

const lerp = (min, max, x) => x * (max - min) + min
const easeOutQuad = x => 1 - (1 - x) * (1 - x)
const animate = (a, b, duration, ease, render, onCancel) => new Promise(resolve => {
    let start, rafId = 0, settled = false
    const finish = () => {
        if (settled) return
        settled = true
        if (rafId) cancelAnimationFrame(rafId)
        onCancel?.(null)
        render(lerp(a, b, 1))
        resolve()
    }
    if (document.hidden || duration <= 0) return finish()
    onCancel?.(finish)
    const step = now => {
        if (settled) return
        if (document.hidden) return finish()
        start ??= now
        const fraction = Math.min(1, (now - start) / duration)
        render(lerp(a, b, ease(fraction)))
        if (fraction < 1) rafId = requestAnimationFrame(step)
        else finish()
    }
    rafId = requestAnimationFrame(step)
})

// collapsed range doesn't return client rects sometimes (or always?)
// try make get a non-collapsed range or element
const uncollapse = range => {
    if (!range?.collapsed) return range
    const { endOffset, endContainer } = range
    if (endContainer.nodeType === 1) {
        const node = endContainer.childNodes[endOffset]
        if (node?.nodeType === 1) return node
        return endContainer
    }
    if (endOffset + 1 < endContainer.length) range.setEnd(endContainer, endOffset + 1)
    else if (endOffset > 1) range.setStart(endContainer, endOffset - 1)
    else return endContainer.parentNode
    return range
}

const makeRange = (doc, node, start, end = start) => {
    const range = doc.createRange()
    range.setStart(node, start)
    range.setEnd(node, end)
    return range
}

// use binary search to find an offset value in a text node
const bisectNode = (doc, node, cb, start = 0, end = node.nodeValue.length) => {
    if (end - start === 1) {
        const result = cb(makeRange(doc, node, start), makeRange(doc, node, end))
        return result < 0 ? start : end
    }
    const mid = Math.floor(start + (end - start) / 2)
    const result = cb(makeRange(doc, node, start, mid), makeRange(doc, node, mid, end))
    return result < 0 ? bisectNode(doc, node, cb, start, mid)
        : result > 0 ? bisectNode(doc, node, cb, mid, end) : mid
}

const { SHOW_ELEMENT, SHOW_TEXT, SHOW_CDATA_SECTION,
    FILTER_ACCEPT, FILTER_REJECT, FILTER_SKIP } = NodeFilter

const filter = SHOW_ELEMENT | SHOW_TEXT | SHOW_CDATA_SECTION

// needed cause there seems to be a bug in `getBoundingClientRect()` in Firefox
// where it fails to include rects that have zero width and non-zero height
// (CSSOM spec says "rectangles [...] of which the height or width is not zero")
// which makes the visible range include an extra space at column boundaries
const getBoundingClientRect = target => {
    let top = Infinity, right = -Infinity, left = Infinity, bottom = -Infinity
    for (const rect of target.getClientRects()) {
        left = Math.min(left, rect.left)
        top = Math.min(top, rect.top)
        right = Math.max(right, rect.right)
        bottom = Math.max(bottom, rect.bottom)
    }
    return new DOMRect(left, top, right - left, bottom - top)
}

const getVisibleRange = (doc, start, end, mapRect) => {
    // first get all visible nodes
    const acceptNode = node => {
        const name = node.localName?.toLowerCase()
        // ignore all scripts, styles, and their children
        if (name === 'script' || name === 'style') return FILTER_REJECT
        if (node.nodeType === 1) {
            const { left, right } = mapRect(node.getBoundingClientRect())
            // no need to check child nodes if it's completely out of view
            if (right < start || left > end) return FILTER_REJECT
            // elements must be completely in view to be considered visible
            // because you can't specify offsets for elements
            if (left >= start && right <= end) return FILTER_ACCEPT
            // TODO: it should probably allow elements that do not contain text
            // because they can exceed the whole viewport in both directions
            // especially in scrolled mode
        } else {
            // ignore empty text nodes
            if (!node.nodeValue?.trim()) return FILTER_SKIP
            // create range to get rect
            const range = doc.createRange()
            range.selectNodeContents(node)
            const { left, right } = mapRect(range.getBoundingClientRect())
            // it's visible if any part of it is in view
            if (right >= start && left <= end) return FILTER_ACCEPT
        }
        return FILTER_SKIP
    }
    const walker = doc.createTreeWalker(doc.body, filter, { acceptNode })
    const nodes = []
    for (let node = walker.nextNode(); node; node = walker.nextNode())
        nodes.push(node)

    // we're only interested in the first and last visible nodes
    const from = nodes[0] ?? doc.body
    const to = nodes[nodes.length - 1] ?? from

    // find the offset at which visibility changes
    const startOffset = from.nodeType === 1 ? 0
        : bisectNode(doc, from, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            if (p.right < start && q.left > start) return 0
            return q.left > start ? -1 : 1
        })
    const endOffset = to.nodeType === 1 ? 0
        : bisectNode(doc, to, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            if (p.right < end && q.left > end) return 0
            return q.left > end ? -1 : 1
        })

    const range = doc.createRange()
    range.setStart(from, startOffset)
    range.setEnd(to, endOffset)
    return range
}

const selectionIsBackward = sel => {
    const range = document.createRange()
    range.setStart(sel.anchorNode, sel.anchorOffset)
    range.setEnd(sel.focusNode, sel.focusOffset)
    return range.collapsed
}

const setSelectionTo = (target, collapse) => {
    let range
    if (target.startContainer) range = target.cloneRange()
    else if (target.nodeType) {
        range = document.createRange()
        range.selectNode(target)
    }
    if (range) {
        const sel = range.startContainer.ownerDocument.defaultView.getSelection()
        if (sel) {
            sel.removeAllRanges()
            if (collapse === -1) range.collapse(true)
            else if (collapse === 1) range.collapse()
            sel.addRange(range)
        }
    }
}

const getDirection = doc => {
    const { defaultView } = doc
    const { writingMode, direction } = defaultView.getComputedStyle(doc.body)
    const vertical = writingMode === 'vertical-rl'
        || writingMode === 'vertical-lr'
    const rtl = doc.body.dir === 'rtl'
        || direction === 'rtl'
        || doc.documentElement.dir === 'rtl'
    return { vertical, rtl }
}

const getBackground = doc => {
    const bodyStyle = doc.defaultView.getComputedStyle(doc.body)
    return bodyStyle.backgroundColor === 'rgba(0, 0, 0, 0)'
        && bodyStyle.backgroundImage === 'none'
        ? doc.defaultView.getComputedStyle(doc.documentElement).background
        : bodyStyle.background
}

const makeMarginals = (length, part) => Array.from({ length }, () => {
    const div = document.createElement('div')
    const child = document.createElement('div')
    div.append(child)
    child.setAttribute('part', part)
    return div
})

const setStylesImportant = (el, styles) => {
    if (!el?.style) return
    const { style } = el
    for (const [k, v] of Object.entries(styles)) style.setProperty(k, v, 'important')
}

class View {
    #observer = new ResizeObserver(() => this.#scheduleExpand())
    #mutationObserver = null
    #lastExpandedKey = ''
    #expandRaf = 0
    #onDocLoad = null
    #onFontsDone = null
    #element = document.createElement('div')
    #iframe = document.createElement('iframe')
    #contentRange = document.createRange()
    #overlayer
    #vertical = false
    #rtl = false
    #column = true
    #size
    #layout = {}
    constructor({ container, onExpand }) {
        this.container = container
        this.onExpand = onExpand
        this.#iframe.setAttribute('part', 'filter')
        this.#element.append(this.#iframe)
        Object.assign(this.#element.style, {
            boxSizing: 'content-box',
            position: 'relative',
            overflow: 'hidden',
            flex: '0 0 auto',
            width: '100%', height: '100%',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
        })
        Object.assign(this.#iframe.style, {
            overflow: 'hidden',
            border: '0',
            display: 'none',
            width: '100%', height: '100%',
        })
        // `allow-scripts` is needed for events because of WebKit bug
        // https://bugs.webkit.org/show_bug.cgi?id=218086
        this.#iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts')
        this.#iframe.setAttribute('scrolling', 'no')
    }
    get element() {
        return this.#element
    }
    get document() {
        return this.#iframe.contentDocument
    }
    #scheduleExpand() {
        if (this.#expandRaf) return
        this.#expandRaf = requestAnimationFrame(() => {
            this.#expandRaf = 0
            this.expand()
        })
    }
    async load(src, afterLoad, beforeRender) {
        if (typeof src !== 'string') throw new Error(`${src} is not string`)
        return new Promise(resolve => {
            this.#iframe.addEventListener('load', () => {
                const doc = this.document
                afterLoad?.(doc)

                // it needs to be visible for Firefox to get computed style
                this.#iframe.style.display = 'block'
                const { vertical, rtl } = getDirection(doc)
                const background = getBackground(doc)
                this.#iframe.style.display = 'none'

                this.#vertical = vertical
                this.#rtl = rtl

                this.#contentRange.selectNodeContents(doc.body)
                const layout = beforeRender?.({ vertical, rtl, background })
                this.#iframe.style.display = 'block'
                this.render(layout)
                this.#observer.observe(doc.body)
                this.#mutationObserver = new MutationObserver(() => this.#scheduleExpand())
                this.#mutationObserver.observe(doc.body, {
                    childList: true,
                    subtree: true,
                })
                this.#onDocLoad = () => {
                    this.setImageSize()
                    this.#scheduleExpand()
                }
                doc.addEventListener('load', this.#onDocLoad, true)
                this.#onFontsDone = () => this.#scheduleExpand()
                doc.fonts?.addEventListener?.('loadingdone', this.#onFontsDone)

                // the resize observer above doesn't work in Firefox
                // (see https://bugzilla.mozilla.org/show_bug.cgi?id=1832939)
                // until the bug is fixed we can at least account for font load
                doc.fonts.ready.then(() => this.#scheduleExpand())

                resolve()
            }, { once: true })
            this.#iframe.src = src
        })
    }
    render(layout) {
        if (!layout) return
        this.#column = layout.flow !== 'scrolled'
        this.#layout = layout
        if (this.#column) this.columnize(layout)
        else this.scrolled(layout)
    }
    scrolled({ gap, columnWidth }) {
        const vertical = this.#vertical
        this.#lastExpandedKey = ''
        const doc = this.document
        if (!doc?.documentElement) return
        const viewH = Math.max(80, Math.floor(this.#element.clientHeight || innerHeight))
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'padding': vertical ? `${gap}px 0` : `0 ${gap}px`,
            'column-width': 'auto',
            'height': 'auto',
            'width': 'auto',
            '--bb-col-w': `${Math.max(80, Math.trunc(columnWidth))}px`,
            '--bb-col-h': `${viewH}px`,
        })
        setStylesImportant(doc.body, {
            [vertical ? 'max-height' : 'max-width']: `${columnWidth}px`,
            'margin': 'auto',
        })
        this.setImageSize()
        this.expand()
    }
    columnize({ width, height, gap, columnWidth }) {
        const vertical = this.#vertical
        this.#size = vertical ? height : width
        this.#lastExpandedKey = ''

        const doc = this.document
        if (!doc?.documentElement) return
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'column-width': `${Math.trunc(columnWidth)}px`,
            'column-count': 'auto',
            'column-gap': `${gap}px`,
            'column-fill': 'auto',
            'height': `${height}px`,
            'width': `${width}px`,
            'padding': vertical ? `${gap / 2}px 0` : `0 ${gap / 2}px`,
            'overflow': 'hidden',
            '--bb-col-h': `${Math.max(80, Math.floor(height))}px`,
            '--bb-col-w': `${Math.max(80, Math.trunc(columnWidth))}px`,
            // force wrap long words
            'overflow-wrap': 'break-word',
            // reset some potentially problematic props
            'position': 'static', 'border': '0', 'margin': '0',
            'max-height': 'none', 'max-width': 'none',
            'min-height': 'none', 'min-width': 'none',
            // fix glyph clipping in WebKit
            '-webkit-line-box-contain': 'block glyphs replaced',
        })
        setStylesImportant(doc.body, {
            'box-sizing': 'border-box',
            'max-height': 'none',
            'max-width': 'none',
            'margin': '0',
            'padding': '0',
        })
        this.setImageSize()
        this.expand()
    }
    #origImageLimits = new WeakMap()
    setImageSize() {
        const { width, height, margin, columnWidth } = this.#layout
        const vertical = this.#vertical
        const doc = this.document
        const root = doc?.body || doc?.documentElement
        if (!root) return
        const colW = Math.max(80, Math.trunc(columnWidth || width))
        const colH = Math.max(80, Math.floor(height))
        for (const el of root.querySelectorAll('img, svg, video, canvas')) {
            let orig = this.#origImageLimits.get(el)
            if (!orig) {
                const cs = doc.defaultView.getComputedStyle(el)
                orig = { maxHeight: cs.maxHeight, maxWidth: cs.maxWidth }
                this.#origImageLimits.set(el, orig)
            }
            const fig = el.closest?.('figure')
            const hasCaption = Boolean(fig?.querySelector('figcaption'))
            const safeH = Math.max(80, colH - (hasCaption ? 64 : 18))
            const safeW = Math.max(80, vertical ? width - margin * 2 : colW)
            const parent = el.parentElement
            const isStandalone = Boolean(
                el.tagName?.toLowerCase() !== 'svg' &&
                parent &&
                ['p', 'div', 'figure', 'section', 'article', 'main', 'body'].includes(parent.tagName?.toLowerCase()) &&
                !Array.from(parent.childNodes).some(
                    n => n !== el && (n.nodeType === 3 ? n.textContent.trim() : n.nodeType === 1 && n.tagName?.toLowerCase() !== 'br')
                )
            )
            setStylesImportant(el, {
                'max-height': vertical
                    ? (orig.maxHeight !== 'none' && orig.maxHeight !== '0px' ? orig.maxHeight : '100%')
                    : `${safeH}px`,
                'max-width': vertical
                    ? `${safeW}px`
                    : (orig.maxWidth !== 'none' && orig.maxWidth !== '0px' && orig.maxWidth.endsWith('%') ? orig.maxWidth : '100%'),
                'object-fit': 'contain',
                'page-break-inside': 'avoid',
                'break-inside': 'avoid',
                'box-sizing': 'border-box',
                ...(isStandalone ? { 'display': 'block', 'margin-inline': 'auto' } : {}),
            })
            if (fig) {
                setStylesImportant(fig, {
                    'page-break-inside': 'avoid',
                    'break-inside': 'avoid',
                    'max-width': '100%',
                    'margin-inline': '0',
                })
            } else if (isStandalone && parent && parent !== doc.body) {
                setStylesImportant(parent, {
                    'page-break-inside': 'avoid',
                    'break-inside': 'avoid',
                    'margin-inline': '0',
                })
            }
        }
    }
    expand() {
        if (!this.document?.documentElement || !this.document?.body) return
        const { documentElement } = this.document
        if (this.#column) {
            if (!this.#size || this.#size < 1) return
            const side = this.#vertical ? 'height' : 'width'
            const otherSide = this.#vertical ? 'width' : 'height'
            const contentRect = this.#contentRange.getBoundingClientRect()
            const rootRect = documentElement.getBoundingClientRect()
            // offset caused by column break at the start of the page
            // which seem to be supported only by WebKit and only for horizontal writing
            const contentStart = this.#vertical ? 0
                : this.#rtl ? rootRect.right - contentRect.right : contentRect.left - rootRect.left
            const rangeSize = contentRect[side] > 0 ? contentStart + contentRect[side] : 0
            const scrollSide = this.#vertical ? 'scrollHeight' : 'scrollWidth'
            // Root scrollWidth/Height includes the previous iframe viewport. After
            // shrinking the font that would keep trailing blank pages indefinitely.
            const contentSize = rangeSize || documentElement[scrollSide]
            const pageCount = Math.max(1, Math.ceil((contentSize - 0.25) / this.#size))
            const expandedSize = pageCount * this.#size
            const expandKey = `c:${this.#size}:${expandedSize}`
            if (expandKey === this.#lastExpandedKey) {
                this.#overlayer?.redraw()
                return
            }
            this.#lastExpandedKey = expandKey
            this.#element.style.padding = '0'
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize + this.#size * 2}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = '0'
                this.#overlayer.element.style.left = this.#vertical ? '0' : `${this.#size}px`
                this.#overlayer.element.style.top = this.#vertical ? `${this.#size}px` : '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.element.style[otherSide] = '100%'
                this.#overlayer.redraw()
            }
        } else {
            const side = this.#vertical ? 'width' : 'height'
            const otherSide = this.#vertical ? 'height' : 'width'
            const scrollSide = this.#vertical ? 'scrollWidth' : 'scrollHeight'
            this.#iframe.style[side] = '1px'
            const rectSize = documentElement.getBoundingClientRect()[side]
            const contentSize = Math.max(rectSize, documentElement[scrollSide] || 0, this.document.body[scrollSide] || 0)
            const expandedSize = Math.max(1, Math.ceil(contentSize))
            const { margin } = this.#layout
            const expandKey = `s:${margin}:${expandedSize}`
            const padding = this.#vertical ? `0 ${margin}px` : `${margin}px 0`
            this.#element.style.padding = padding
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            if (expandKey === this.#lastExpandedKey) {
                this.#overlayer?.redraw()
                return
            }
            this.#lastExpandedKey = expandKey
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = padding
                this.#overlayer.element.style.left = '0'
                this.#overlayer.element.style.top = '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.element.style[otherSide] = '100%'
                this.#overlayer.redraw()
            }
        }
        this.onExpand()
    }
    set overlayer(overlayer) {
        this.#overlayer = overlayer
        this.#element.append(overlayer.element)
        // Layout precedes attachment. Align even when the page count never changes.
        this.#lastExpandedKey = ''
        this.expand()
    }
    get overlayer() {
        return this.#overlayer
    }
    destroy() {
        if (this.#expandRaf) cancelAnimationFrame(this.#expandRaf)
        this.#expandRaf = 0
        this.#mutationObserver?.disconnect()
        this.#mutationObserver = null
        if (this.document) {
            this.#observer.unobserve(this.document.body)
            if (this.#onDocLoad) this.document.removeEventListener('load', this.#onDocLoad, true)
            if (this.#onFontsDone) this.document.fonts?.removeEventListener?.('loadingdone', this.#onFontsDone)
        }
        this.#onDocLoad = null
        this.#onFontsDone = null
    }
}

// NOTE: everything here assumes the so-called "negative scroll type" for RTL
export class Paginator extends HTMLElement {
    static observedAttributes = [
        'flow', 'gap', 'margin',
        'max-inline-size', 'max-block-size', 'max-column-count',
    ]
    #root = this.attachShadow({ mode: 'closed' })
    #observer = new ResizeObserver(() => this.render())
    #top
    #background
    #container
    #header
    #footer
    #prevNav
    #nextNav
    #view
    #vertical = false
    #rtl = false
    #margin = 0
    #index = -1
    #anchor = 0 // anchor view to a fraction (0-1), Range, or Element
    #justAnchored = false
    #pageSize = 0
    #columns = 1
    #loading = false
    #animCancel = null
    #locked = false // while true, prevent any further navigation
    #turnGen = 0
    #navigating = false
    #queuedTurns = []
    #renderPending = false
    #scrollNavLastAt = 0
    #scrollTouch = null
    #styles
    #styleMap = new WeakMap()
    #mediaQuery = matchMedia('(prefers-color-scheme: dark)')
    #mediaQueryListener
    #scrollBounds
    #touchState
    #touchScrolled
    #lastVisibleRange
    constructor() {
        super()
        this.#root.innerHTML = `<style>
        :host {
            display: block;
            container-type: size;
        }
        :host, #top {
            box-sizing: border-box;
            position: relative;
            overflow: hidden;
            width: 100%;
            height: 100%;
        }
        #top {
            --_gap: 7%;
            --_margin: 48px;
            --_max-inline-size: 720px;
            --_max-block-size: 1440px;
            --_max-column-count: 2;
            --_max-column-count-portrait: 1;
            --_max-column-count-spread: var(--_max-column-count);
            --_half-gap: calc(var(--_gap) / 2);
            --_max-width: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            --_max-height: var(--_max-block-size);
            display: grid;
            grid-template-columns:
                minmax(var(--_half-gap), 1fr)
                var(--_half-gap)
                minmax(0, calc(var(--_max-width) - var(--_gap)))
                var(--_half-gap)
                minmax(var(--_half-gap), 1fr);
            grid-template-rows:
                minmax(var(--_margin), 1fr)
                minmax(0, var(--_max-height))
                minmax(var(--_margin), 1fr);
            &.vertical {
                --_max-column-count-spread: var(--_max-column-count-portrait);
                --_max-width: var(--_max-block-size);
                --_max-height: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            }
            @container (orientation: portrait) {
                & {
                    --_max-column-count-spread: var(--_max-column-count-portrait);
                }
                &.vertical {
                    --_max-column-count-spread: var(--_max-column-count);
                }
            }
        }
        #background {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
        }
        #container {
            grid-column: 2 / 5;
            grid-row: 2;
            overflow: hidden;
        }
        :host([flow="scrolled"]) #container {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
            overflow: auto;
        }
        #header {
            grid-column: 3 / 4;
            grid-row: 1;
        }
        #footer {
            grid-column: 3 / 4;
            grid-row: 3;
            align-self: end;
        }
        #header, #footer {
            display: grid;
            height: var(--_margin);
        }
        :is(#header, #footer) > * {
            display: flex;
            align-items: center;
            min-width: 0;
        }
        :is(#header, #footer) > * > * {
            width: 100%;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
            text-align: center;
            font-size: .75em;
            opacity: .6;
        }
        .bb-scroll-nav {
            display: flex;
            align-items: center;
            justify-content: center;
            width: min(var(--_max-inline-size, 720px), calc(100% - 32px));
            min-height: 44px;
            margin: 16px auto;
            padding: 10px 16px;
            border-radius: 999px;
            border: 1px solid color-mix(in srgb, currentColor 22%, transparent);
            background: transparent;
            color: var(--color-ink, inherit);
            font: inherit;
            font-size: 14px;
            font-weight: 600;
            cursor: pointer;
        }
        .bb-scroll-nav[hidden] {
            display: none;
        }
        </style>
        <div id="top">
            <div id="background" part="filter"></div>
            <div id="header"></div>
            <div id="container">
                <button id="prevNav" class="bb-scroll-nav" type="button" hidden></button>
                <button id="nextNav" class="bb-scroll-nav" type="button" hidden></button>
            </div>
            <div id="footer"></div>
        </div>
        `

        this.#top = this.#root.getElementById('top')
        this.#background = this.#root.getElementById('background')
        this.#container = this.#root.getElementById('container')
        this.#header = this.#root.getElementById('header')
        this.#footer = this.#root.getElementById('footer')
        this.#prevNav = this.#root.getElementById('prevNav')
        this.#nextNav = this.#root.getElementById('nextNav')
        this.#prevNav.addEventListener('click', () => {
            const idx = this.#adjacentIndex(-1)
            if (idx != null) this.goTo({ index: idx, anchor: () => 1 })
        })
        this.#nextNav.addEventListener('click', () => {
            const idx = this.#adjacentIndex(1)
            if (idx != null) this.goTo({ index: idx, anchor: () => 0 })
        })

        this.#observer.observe(this.#container)
        this.#container.addEventListener('scroll', () => this.dispatchEvent(new Event('scroll')))
        this.#container.addEventListener('scroll', debounce(() => {
            if (this.scrolled) {
                if (this.#justAnchored) this.#justAnchored = false
                else this.#afterScroll('scroll')
            }
        }, 250))

        const onScrollWheel = (e) => {
            if (!this.scrolled || this.#vertical || this.#navigating || this.#locked) return
            const now = Date.now()
            if (now - this.#scrollNavLastAt < 450) return
            const el = this.#container
            if (e.deltaY > 18 && el.scrollHeight - (el.scrollTop + el.clientHeight) <= 4) {
                const idx = this.#adjacentIndex(1)
                if (idx != null) {
                    e.preventDefault()
                    this.#scrollNavLastAt = now
                    void this.goTo({ index: idx, anchor: () => 0 })
                }
            } else if (e.deltaY < -18 && el.scrollTop <= 4) {
                const idx = this.#adjacentIndex(-1)
                if (idx != null) {
                    e.preventDefault()
                    this.#scrollNavLastAt = now
                    void this.goTo({ index: idx, anchor: () => 1 })
                }
            }
        }
        this.#container.addEventListener('wheel', onScrollWheel, { passive: false })
        this.addEventListener('load', ({ detail: { doc } }) => {
            doc.addEventListener('wheel', onScrollWheel, { passive: false })
        })

        const opts = { passive: false }
        this.addEventListener('touchstart', this.#onTouchStart.bind(this), opts)
        this.addEventListener('touchmove', this.#onTouchMove.bind(this), opts)
        this.addEventListener('touchend', this.#onTouchEnd.bind(this))
        this.addEventListener('touchcancel', this.#onTouchCancel.bind(this))
        this.addEventListener('load', ({ detail: { doc } }) => {
            doc.addEventListener('touchstart', this.#onTouchStart.bind(this), opts)
            doc.addEventListener('touchmove', this.#onTouchMove.bind(this), opts)
            doc.addEventListener('touchend', this.#onTouchEnd.bind(this))
            doc.addEventListener('touchcancel', this.#onTouchCancel.bind(this))
        })

        this.addEventListener('relocate', ({ detail }) => {
            if (detail.reason === 'selection') setSelectionTo(this.#anchor, 0)
            else if (detail.reason === 'navigation') {
                if (this.#anchor === 1) setSelectionTo(detail.range, 1)
                else if (typeof this.#anchor === 'number')
                    setSelectionTo(detail.range, -1)
                else setSelectionTo(this.#anchor, -1)
            }
        })
        const checkPointerSelection = debounce((range, sel) => {
            if (!sel.rangeCount) return
            const selRange = sel.getRangeAt(0)
            const backward = selectionIsBackward(sel)
            if (backward && selRange.compareBoundaryPoints(Range.START_TO_START, range) < 0)
                this.prev()
            else if (!backward && selRange.compareBoundaryPoints(Range.END_TO_END, range) > 0)
                this.next()
        }, 700)
        this.addEventListener('load', ({ detail: { doc } }) => {
            let isPointerSelecting = false
            doc.addEventListener('pointerdown', () => isPointerSelecting = true)
            doc.addEventListener('pointerup', () => isPointerSelecting = false)
            let isKeyboardSelecting = false
            doc.addEventListener('keydown', () => isKeyboardSelecting = true)
            doc.addEventListener('keyup', () => isKeyboardSelecting = false)
            doc.addEventListener('selectionchange', () => {
                if (this.scrolled) return
                const range = this.#lastVisibleRange
                if (!range) return
                const sel = doc.getSelection()
                if (!sel.rangeCount) return
                if (isPointerSelecting && sel.type === 'Range')
                    checkPointerSelection(range, sel)
                else if (isKeyboardSelecting) {
                    const selRange = sel.getRangeAt(0).cloneRange()
                    const backward = selectionIsBackward(sel)
                    if (!backward) selRange.collapse()
                    this.#scrollToAnchor(selRange)
                }
            })
            doc.addEventListener('focusin', e => this.scrolled ? null :
                // NOTE: `requestAnimationFrame` is needed in WebKit
                requestAnimationFrame(() => this.#scrollToAnchor(e.target)))
        })

        this.#mediaQueryListener = () => {
            if (!this.#view) return
            this.#background.style.background = getBackground(this.#view.document)
        }
        this.#mediaQuery.addEventListener('change', this.#mediaQueryListener)
    }
    #scheduleRender() {
        if (this.#renderPending) return
        this.#renderPending = true
        queueMicrotask(() => {
            this.#renderPending = false
            this.render()
        })
    }
    attributeChangedCallback(name, _, value) {
        switch (name) {
            case 'flow':
                this.#scheduleRender()
                break
            case 'gap':
            case 'margin':
            case 'max-block-size':
            case 'max-column-count':
            case 'max-inline-size':
                this.#top.style.setProperty('--_' + name, value)
                this.#scheduleRender()
                break
        }
    }
    open(book) {
        this.bookDir = book.dir
        this.sections = book.sections
        book.transformTarget?.addEventListener('data', ({ detail }) => {
            if (detail.type !== 'text/css') return
            const rewriteViewportUnits = css => css.replace(
                /url\([^)]*\)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@(?:media|supports)[^{;]+|(?<![\w.-])(-?\d*\.?\d+)(vw|vh)(?![\w-])/gi,
                (match, num, unit) => {
                    if (!unit) return match
                    const v = unit.toLowerCase() === 'vw' ? '--bb-col-w' : '--bb-col-h'
                    return `calc(var(${v}, 100%) * ${parseFloat(num) / 100})`
                },
            )
            detail.data = Promise.resolve(detail.data).then(data => rewriteViewportUnits(data
                // unprefix as most of the props are (only) supported unprefixed
                .replace(/(?<=[{\s;])-epub-/gi, ''))
                // `page-break-*` unsupported in columns; replace with `column-break-*`
                .replace(/page-break-(after|before|inside)\s*:/gi, (_, x) =>
                    `-webkit-column-break-${x}:`)
                .replace(/break-(after|before|inside)\s*:\s*(avoid-)?page/gi, (_, x, y) =>
                    `break-${x}: ${y ?? ''}column`))
        })
    }
    #createView() {
        if (this.#view) {
            this.#view.destroy()
            this.#container.removeChild(this.#view.element)
        }
        this.#view = new View({
            container: this,
            onExpand: () => this.#scrollToAnchor(this.#anchor),
        })
        this.#container.insertBefore(this.#view.element, this.#nextNav)
        return this.#view
    }
    #syncScrollNav() {
        const show = this.scrolled && !this.#vertical && this.#index >= 0
        if (this.#prevNav) {
            this.#prevNav.textContent = `← ${this.getAttribute('prev-label') || ''}`.trim()
            this.#prevNav.hidden = !(show && this.#adjacentIndex(-1) != null)
        }
        if (this.#nextNav) {
            this.#nextNav.textContent = `${this.getAttribute('next-label') || ''} →`.trim()
            this.#nextNav.hidden = !(show && this.#adjacentIndex(1) != null)
        }
    }
    get #scrollBaseOffset() {
        return this.scrolled && !this.#vertical ? (this.#view?.element?.offsetTop || 0) : 0
    }
    #beforeRender({ vertical, rtl, background }) {
        this.#vertical = vertical
        this.#rtl = rtl
        this.#top.classList.toggle('vertical', vertical)

        // set background to `doc` background
        // this is needed because the iframe does not fill the whole element
        this.#background.style.background = background

        const rawBox = this.#container.getBoundingClientRect()
        const rawW = Math.floor(this.#container.clientWidth || rawBox.width)
        const rawH = Math.floor(this.#container.clientHeight || rawBox.height)
        if (rawW < 1 || rawH < 1) return null
        const rawSize = vertical ? rawH : rawW

        const style = getComputedStyle(this.#top)
        const maxInlineSize = parseFloat(style.getPropertyValue('--_max-inline-size'))
        const maxColumnCount = parseInt(style.getPropertyValue('--_max-column-count-spread'))
        const margin = parseFloat(style.getPropertyValue('--_margin'))
        this.#margin = margin

        const g = parseFloat(style.getPropertyValue('--_gap')) / 100
        // Integer even gap >= 16px guarantees column stride === #pageSize with zero subpixel drift.
        const rawGap = Math.max(16, Math.round(-g / (g - 1) * rawSize))
        const gap = rawGap - (rawGap % 2)

        const flow = this.getAttribute('flow')
        if (flow === 'scrolled') {
            this.#pageSize = 0
            this.#columns = 1
            // FIXME: vertical-rl only, not -lr
            this.setAttribute('dir', vertical ? 'rtl' : 'ltr')
            this.#top.style.padding = '0'
            const columnWidth = maxInlineSize

            this.heads = null
            this.feet = null
            this.#header.replaceChildren()
            this.#footer.replaceChildren()

            return { flow, margin, gap, columnWidth }
        }

        const divisor = Math.min(maxColumnCount, Math.ceil(rawSize / maxInlineSize))
        const columnWidth = Math.max(1, Math.floor(rawSize / divisor) - gap)
        const pageSize = (columnWidth + gap) * divisor
        this.#pageSize = pageSize
        this.#columns = divisor
        const width = vertical ? rawW : pageSize
        const height = vertical ? pageSize : rawH
        this.setAttribute('dir', rtl ? 'rtl' : 'ltr')

        const marginalDivisor = vertical
            ? Math.min(2, Math.ceil(rawW / maxInlineSize))
            : divisor
        const marginalStyle = {
            gridTemplateColumns: `repeat(${marginalDivisor}, 1fr)`,
            gap: `${gap}px`,
            direction: this.bookDir === 'rtl' ? 'rtl' : 'ltr',
        }
        Object.assign(this.#header.style, marginalStyle)
        Object.assign(this.#footer.style, marginalStyle)
        const heads = makeMarginals(marginalDivisor, 'head')
        const feet = makeMarginals(marginalDivisor, 'foot')
        this.heads = heads.map(el => el.children[0])
        this.feet = feet.map(el => el.children[0])
        this.#header.replaceChildren(...heads)
        this.#footer.replaceChildren(...feet)

        return { height, width, margin, gap, columnWidth }
    }
    render() {
        if (!this.#view || this.#loading) return
        const layout = this.#beforeRender({
            vertical: this.#vertical,
            rtl: this.#rtl,
        })
        if (!layout) return
        this.#view.render(layout)
        this.#syncScrollNav()
        this.#scrollToAnchor(this.#anchor)
    }
    expand() {
        if (this.#loading) return
        this.#view?.expand()
    }
    get columns() {
        return this.#columns
    }
    get scrolled() {
        return this.getAttribute('flow') === 'scrolled'
    }
    get scrollProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'scrollLeft' : 'scrollTop')
            : scrolled ? 'scrollTop' : 'scrollLeft'
    }
    get sideProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'width' : 'height')
            : scrolled ? 'height' : 'width'
    }
    get size() {
        if (!this.scrolled && this.#pageSize > 0) return this.#pageSize
        return this.#container[this.sideProp === 'width' ? 'clientWidth' : 'clientHeight']
            || this.#container.getBoundingClientRect()[this.sideProp]
    }
    get viewSize() {
        return this.#view.element[this.sideProp === 'width' ? 'offsetWidth' : 'offsetHeight']
            || this.#view.element.getBoundingClientRect()[this.sideProp]
    }
    get start() {
        return Math.abs(this.#container[this.scrollProp])
    }
    get end() {
        return this.start + this.size
    }
    get page() {
        return this.size > 0 ? Math.floor(((this.start + this.end) / 2) / this.size) : 0
    }
    get pages() {
        return this.size > 0 ? Math.round(this.viewSize / this.size) : 0
    }
    scrollBy(dx, dy) {
        const delta = this.#vertical ? dy : dx
        const element = this.#container
        const { scrollProp } = this
        const [offset, a, b] = this.#scrollBounds
        const rtl = this.#rtl
        const min = rtl ? offset - b : offset - a
        const max = rtl ? offset + a : offset + b
        element[scrollProp] = Math.max(min, Math.min(max,
            element[scrollProp] + delta))
    }
    snap(vx, vy) {
        if (this.#locked || this.#navigating || !this.#scrollBounds || !this.size) return
        const velocity = this.#vertical ? vy : vx
        const [offset, a, b] = this.#scrollBounds
        const { start, end, size } = this
        const min = Math.abs(offset) - a
        const max = Math.abs(offset) + b
        const d = velocity * (this.#rtl ? -size : size)
        const page = Math.floor(
            Math.max(min, Math.min(max, (start + end) / 2
                + (isNaN(d) ? 0 : d))) / size)

        // A swipe and a button press share the same chapter-load queue.
        return this.#turnPage(page <= 0 ? -1 : 1, undefined, page)
    }
    #onTouchStart(e) {
        if (this.scrolled && !this.#vertical) {
            const touch = e.changedTouches[0]
            const el = this.#container
            this.#scrollTouch = touch ? {
                y: touch.screenY,
                atTop: el.scrollTop <= 4,
                atBot: el.scrollHeight - (el.scrollTop + el.clientHeight) <= 4,
            } : null
        }
        if (this.hasAttribute('no-touch-drag')) return
        if (this.#locked || e.touches?.length !== 1) {
            this.#touchState = null
            return
        }
        if (e.target?.closest?.('a,button,input,select,textarea,dialog,.selection-menu,.reader-bar,#readerProgress')) {
            this.#touchState = null
            return
        }
        if (String(this.#view?.document?.getSelection?.() || '').trim().length > 0) {
            this.#touchState = null
            return
        }
        const touch = e.touches[0] || e.changedTouches[0]
        this.#touchState = touch ? {
            x: touch.screenX, y: touch.screenY,
            startX: touch.screenX, startY: touch.screenY,
            t: e.timeStamp,
            vx: 0, vy: 0,
            dragging: false,
            pinched: false,
        } : null
    }
    #onTouchMove(e) {
        if (this.hasAttribute('no-touch-drag')) return
        const state = this.#touchState
        if (!state || state.pinched) return
        if (e.touches.length > 1 || (globalThis.visualViewport?.scale ?? 1) > 1.05) {
            state.pinched = true
            if (this.#touchScrolled) {
                this.#touchScrolled = false
                this.snap(0, 0)
            }
            return
        }
        if (this.scrolled) return
        const touch = e.changedTouches[0]
        if (!touch) return
        const x = touch.screenX, y = touch.screenY
        if (!state.dragging) {
            const totalDx = Math.abs(x - state.startX)
            const totalDy = Math.abs(y - state.startY)
            const primary = this.#vertical ? totalDy : totalDx
            const cross = this.#vertical ? totalDx : totalDy
            // The tap zone owns this movement. Never also arm a swipe.
            if (Math.hypot(totalDx, totalDy) <= Number(this.getAttribute('tap-slop'))) return
            if (cross > primary * 1.1) {
                state.pinched = true
                return
            }
            state.dragging = true
            this.#touchScrolled = true
        }
        e.preventDefault()
        const dx = state.x - x, dy = state.y - y
        const dt = Math.max(1, e.timeStamp - state.t)
        state.x = x
        state.y = y
        state.t = e.timeStamp
        state.vx = dx / dt
        state.vy = dy / dt
        this.scrollBy(dx, dy)
    }
    #onTouchEnd(e) {
        if (this.scrolled && !this.#vertical && this.#scrollTouch && !this.#navigating && !this.#locked) {
            const touch = e.changedTouches?.[0]
            const st = this.#scrollTouch
            this.#scrollTouch = null
            const now = Date.now()
            if (touch && now - this.#scrollNavLastAt >= 450) {
                const dy = st.y - touch.screenY
                const el = this.#container
                if (st.atBot && dy > 56 && el.scrollHeight - (el.scrollTop + el.clientHeight) <= 4) {
                    const idx = this.#adjacentIndex(1)
                    if (idx != null) {
                        this.#scrollNavLastAt = now
                        void this.goTo({ index: idx, anchor: () => 0 })
                    }
                } else if (st.atTop && dy < -56 && el.scrollTop <= 4) {
                    const idx = this.#adjacentIndex(-1)
                    if (idx != null) {
                        this.#scrollNavLastAt = now
                        void this.goTo({ index: idx, anchor: () => 1 })
                    }
                }
            }
        }
        if (this.hasAttribute('no-touch-drag')) return
        const state = this.#touchState
        const wasDragging = this.#touchScrolled
        this.#touchScrolled = false
        this.#touchState = null
        if (this.scrolled || this.#locked || !wasDragging || !state || state.pinched) return
        if (typeof window !== 'undefined') window.__bbLastTurnAt = Date.now()

        // XXX: Firefox seems to report scale as 1... sometimes...?
        // at this point I'm basically throwing `requestAnimationFrame` at
        // anything that doesn't work
        const gen = this.#turnGen
        requestAnimationFrame(() => {
            if (gen !== this.#turnGen || this.scrolled || this.#locked || this.#navigating) return
            if (Math.abs((globalThis.visualViewport?.scale ?? 1) - 1) < 0.05)
                this.snap(state.vx, state.vy)
        })
    }
    #onTouchCancel() {
        if (this.hasAttribute('no-touch-drag')) return
        const wasDragging = this.#touchScrolled
        this.#touchScrolled = false
        this.#touchState = null
        if (wasDragging && !this.scrolled && !this.#locked) this.snap(0, 0)
    }
    // allows one to process rects as if they were LTR and horizontal
    #getRectMapper() {
        if (this.scrolled) {
            const size = this.viewSize
            const margin = this.#margin
            return this.#vertical
                ? ({ left, right }) =>
                    ({ left: size - right - margin, right: size - left - margin })
                : ({ top, bottom }) => ({ left: top + margin, right: bottom + margin })
        }
        const pxSize = this.pages * this.size
        return this.#rtl
            ? ({ left, right }) =>
                ({ left: pxSize - right, right: pxSize - left })
            : this.#vertical
                ? ({ top, bottom }) => ({ left: top, right: bottom })
                : f => f
    }
    async #scrollToRect(rect, reason) {
        if (this.scrolled) {
            const offset = this.#getRectMapper()(rect).left - this.#margin + this.#scrollBaseOffset
            return this.#scrollTo(offset, reason)
        }
        const offset = this.#getRectMapper()(rect).left
        return this.#scrollToPage(Math.floor(offset / this.size) + (this.#rtl ? -1 : 1), reason)
    }
    async #scrollTo(offset, reason, smooth) {
        const element = this.#container
        const { scrollProp, size } = this
        if (element[scrollProp] === offset) {
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
            return
        }
        // FIXME: vertical-rl only, not -lr
        if (this.scrolled && this.#vertical) offset = -offset
        const animMs = this.hasAttribute('animation-ms') ? Number(this.getAttribute('animation-ms')) : 220
        const snapMs = this.hasAttribute('snap-ms') ? Number(this.getAttribute('snap-ms')) : 220
        const duration = reason === 'snap' ? snapMs : animMs
        if ((reason === 'snap' || smooth) && this.hasAttribute('animated') && duration > 0) return animate(
            element[scrollProp], offset, duration, easeOutQuad,
            x => element[scrollProp] = x,
            fn => { this.#animCancel = fn },
        ).then(() => {
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
        })
        else {
            element[scrollProp] = offset
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
        }
    }
    async #scrollToPage(page, reason, smooth) {
        const offset = this.size * (this.#rtl ? -page : page)
        return this.#scrollTo(offset, reason, smooth)
    }
    async scrollToAnchor(anchor, select) {
        return this.#scrollToAnchor(anchor, select ? 'selection' : 'navigation')
    }
    async #scrollToAnchor(anchor, reason = 'anchor') {
        this.#anchor = anchor
        const rects = uncollapse(anchor)?.getClientRects?.()
        // if anchor is an element or a range
        if (rects) {
            // when the start of the range is immediately after a hyphen in the
            // previous column, there is an extra zero width rect in that column
            const rect = Array.from(rects)
                .find(r => r.width > 0 && r.height > 0) || rects[0]
            if (!rect) return
            await this.#scrollToRect(rect, reason)
            return
        }
        // if anchor is a fraction
        if (this.scrolled) {
            await this.#scrollTo(anchor * this.viewSize + this.#scrollBaseOffset, reason)
            return
        }
        const { pages } = this
        if (!pages) return
        const textPages = pages - 2
        const newPage = Math.round(anchor * (textPages - 1))
        await this.#scrollToPage(newPage + 1, reason)
    }
    #getVisibleRange() {
        if (!this.#view?.document?.body) return null
        if (this.scrolled) {
            const base = this.#scrollBaseOffset
            const relStart = Math.max(0, this.start - base)
            const relEnd = Math.max(0, this.end - base)
            return getVisibleRange(this.#view.document,
                relStart + this.#margin, relEnd - this.#margin, this.#getRectMapper())
        }
        const size = this.#rtl ? -this.size : this.size
        return getVisibleRange(this.#view.document,
            this.start - size, this.end - size, this.#getRectMapper())
    }
    #afterScroll(reason) {
        if (this.#loading || !this.#view?.document?.body) return
        // Do not overwrite anchor or emit relocate for blank sentinel pages during cross-chapter turns.
        if (!this.scrolled && this.pages > 2 && (this.page <= 0 || this.page >= this.pages - 1)
            && (reason === 'page' || reason === 'snap')) return
        const range = this.#getVisibleRange()
        if (!range) return
        this.#lastVisibleRange = range
        // Replace numeric fraction anchors > 0 (e.g. 1 when turning back to a previous chapter,
        // or 0.5 from progress jump) with the visible range so font resizes keep the reader on the visible text.
        const wasFraction = typeof this.#anchor === 'number' && this.#anchor > 0
        if (reason !== 'selection' && (wasFraction || (reason !== 'navigation' && reason !== 'anchor')))
            this.#anchor = range
        else this.#justAnchored = true

        const index = this.#index
        const detail = { reason, range, index }
        if (this.scrolled) {
            const rel = Math.max(0, this.start - this.#scrollBaseOffset)
            detail.fraction = this.viewSize > 0 ? Math.min(1, rel / this.viewSize) : 0
        }
        else if (this.pages > 0) {
            const { page, pages } = this
            this.#header.style.visibility = page > 1 ? 'visible' : 'hidden'
            detail.fraction = (page - 1) / (pages - 2)
            detail.size = 1 / (pages - 2)
        }
        this.dispatchEvent(new CustomEvent('relocate', { detail }))
    }
    async #display(promise) {
        const { index, src, anchor, onLoad, select } = await promise
        this.#index = index
        const hasFocus = this.#view?.document?.hasFocus()
        if (src) {
            this.#loading = true
            try {
                const view = this.#createView()
                const afterLoad = doc => {
                    if (doc.head) {
                        const $styleBefore = doc.createElement('style')
                        doc.head.prepend($styleBefore)
                        const $style = doc.createElement('style')
                        doc.head.append($style)
                        this.#styleMap.set(doc, [$styleBefore, $style])
                    }
                    onLoad?.({ doc, index })
                }
                const beforeRender = this.#beforeRender.bind(this)
                await view.load(src, afterLoad, beforeRender)
                this.dispatchEvent(new CustomEvent('create-overlayer', {
                    detail: {
                        doc: view.document, index,
                        attach: overlayer => view.overlayer = overlayer,
                    },
                }))
                this.#view = view
            } finally {
                this.#loading = false
            }
        }
        this.#syncScrollNav()
        await this.scrollToAnchor((typeof anchor === 'function'
            ? anchor(this.#view.document) : anchor) ?? 0, select)
        if (hasFocus) this.focusView()
    }
    #canGoToIndex(index) {
        return index >= 0 && index <= this.sections.length - 1
    }
    async #goTo({ index, anchor, select}) {
        if (index === this.#index) await this.#display({ index, anchor, select })
        else {
            const oldIndex = this.#index
            const onLoad = detail => {
                this.sections[oldIndex]?.unload?.()
                this.setStyles(this.#styles)
                this.dispatchEvent(new CustomEvent('load', { detail }))
            }
            // Keep the current section intact on failure. A later turn can retry.
            const src = await this.sections[index].load()
            if (!src) throw new Error(`Failed to load section ${index}`)
            await this.#display({ index, src, anchor, onLoad, select })
        }
    }
    async goTo(target) {
        if (this.#locked) return
        this.#turnGen++
        this.#queuedTurns.length = 0
        const resolved = await target
        if (this.#canGoToIndex(resolved.index)) return this.#goTo(resolved)
    }
    #scrollPrev(distance) {
        if (!this.#view) return true
        if (this.scrolled) {
            const base = this.#scrollBaseOffset
            if (this.start - base > 2) return this.#scrollTo(
                Math.max(base, this.start - (distance ?? this.size)), null, true)
            return true
        }
        if (this.atStart) return
        if (this.page <= 1) return true
        const page = this.page - 1
        return this.#scrollToPage(page, 'page', true).then(() => page <= 0)
    }
    #scrollNext(distance) {
        if (!this.#view) return true
        if (this.scrolled) {
            const limit = this.#scrollBaseOffset + this.viewSize
            if (limit - this.end > 2) return this.#scrollTo(
                Math.min(limit, distance ? this.start + distance : this.end), null, true)
            return true
        }
        if (this.atEnd) return
        if (this.page >= this.pages - 2) return true
        const page = this.page + 1
        const pages = this.pages
        return this.#scrollToPage(page, 'page', true).then(() => page >= pages - 1)
    }
    get atStart() {
        return this.#adjacentIndex(-1) == null && this.page <= 1
    }
    get atEnd() {
        return this.#adjacentIndex(1) == null && this.page >= this.pages - 2
    }
    #adjacentIndex(dir) {
        for (let index = this.#index + dir; this.#canGoToIndex(index); index += dir)
            if (this.sections[index]?.linear !== 'no') return index
    }
    async #turnPage(dir, distance, snapPage) {
        if (this.#animCancel) {
            this.#animCancel()
            if (!this.#navigating) this.#locked = false
        }
        if (this.#navigating || this.#locked) {
            if (this.#queuedTurns.length < 12) this.#queuedTurns.push({ dir, distance, snapPage })
            return
        }
        const gen = ++this.#turnGen
        this.#navigating = true
        this.#locked = true
        this.#queuedTurns.push({ dir, distance, snapPage })
        try {
            while (this.#queuedTurns.length && gen === this.#turnGen) {
                const next = this.#queuedTurns.shift()
                const prev = next.dir === -1
                let shouldGo
                if (next.snapPage != null) {
                    shouldGo = next.snapPage <= 0 || next.snapPage >= this.pages - 1
                    if (!shouldGo) await this.#scrollToPage(next.snapPage, 'snap')
                } else {
                    shouldGo = await (prev ? this.#scrollPrev(next.distance) : this.#scrollNext(next.distance))
                }
                if (gen !== this.#turnGen) break
                if (shouldGo) await this.#goTo({
                    index: this.#adjacentIndex(next.dir),
                    anchor: prev ? () => 1 : () => 0,
                })
                const lockMs = this.hasAttribute('lock-ms') ? Number(this.getAttribute('lock-ms')) : 0
                if (!this.#queuedTurns.length && (shouldGo || !this.hasAttribute('animated')) && lockMs > 0) {
                    await wait(lockMs)
                }
            }
        } finally {
            this.#locked = false
            this.#queuedTurns.length = 0
            this.#navigating = false
        }
    }
    prev(distance) {
        return this.#turnPage(-1, distance)
    }
    next(distance) {
        return this.#turnPage(1, distance)
    }
    prevSection() {
        return this.goTo({ index: this.#adjacentIndex(-1) })
    }
    nextSection() {
        return this.goTo({ index: this.#adjacentIndex(1) })
    }
    firstSection() {
        const index = this.sections.findIndex(section => section.linear !== 'no')
        return this.goTo({ index })
    }
    lastSection() {
        const index = this.sections.findLastIndex(section => section.linear !== 'no')
        return this.goTo({ index })
    }
    getContents() {
        if (this.#view) return [{
            index: this.#index,
            overlayer: this.#view.overlayer,
            doc: this.#view.document,
        }]
        return []
    }
    setStyles(styles) {
        this.#styles = styles
        const $$styles = this.#styleMap.get(this.#view?.document)
        if (!$$styles) return
        const [$beforeStyle, $style] = $$styles
        if (Array.isArray(styles)) {
            const [beforeStyle, style] = styles
            $beforeStyle.textContent = beforeStyle
            $style.textContent = style
        } else $style.textContent = styles

        // NOTE: needs `requestAnimationFrame` in Chromium
        requestAnimationFrame(() => {
            if (this.#view?.document) this.#background.style.background = getBackground(this.#view.document)
            this.#view?.expand()
        })

        // needed because the resize observer doesn't work in Firefox
        this.#view?.document?.fonts?.ready?.then(() => this.expand())
    }
    focusView() {
        this.#view.document.defaultView.focus()
    }
    destroy() {
        this.#observer.unobserve(this)
        this.#view.destroy()
        this.#view = null
        this.sections[this.#index]?.unload?.()
        this.#mediaQuery.removeEventListener('change', this.#mediaQueryListener)
    }
}

customElements.define('foliate-paginator', Paginator)
