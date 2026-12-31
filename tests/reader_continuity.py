"""After cloudflare build:assets, run python tests/reader_continuity.py [chromium|webkit]."""
import io
import json
import os
import sys
import zipfile
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright
from reader_gestures import verify_selection, verify_throttled_start

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / 'cloudflare/.assets'
UI = json.loads((ROOT / 'config.json').read_text('utf8'))['ui']
READER = UI['reader']
COLORS = next(a for a in READER['addons'] if a['id'] == 'selection')['annotations']['colors']
COUNT = 480
BOOK = 'a' * 32


def fixture(fmt, rich=False):
    chapters = []
    for cidx, base in enumerate((0, COUNT // 2)):
        words = [f'word{i:04}' for i in range(base, base + COUNT // 2)]
        if rich and cidx == 0 and fmt == 'epub':
            styled = [
                f'<em>{w}</em>' if i % 17 == 0 else f'<strong>{w}</strong>' if i % 23 == 0 else w
                for i, w in enumerate(words)
            ]
            chapters.append(''.join('<p>' + ' '.join(styled[i:i+40]) + '</p>' for i in range(0, len(styled), 40)))
        else:
            chapters.append(''.join('<p>' + ' '.join(words[i:i+40]) + '</p>' for i in range(0, len(words), 40)))
    if fmt == 'fb2':
        body = ''.join(f'<section>{c}</section>' for c in chapters)
        return ('<?xml version="1.0" encoding="UTF-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0">'
                '<description><title-info><book-title>Test</book-title><lang>en</lang></title-info></description>'
                f'<body>{body}</body></FictionBook>').encode()
    data = io.BytesIO()
    with zipfile.ZipFile(data, 'w') as z:
        z.writestr('mimetype', 'application/epub+zip')
        z.writestr('META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
                   '<rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
        z.writestr('book.opf', '<package xmlns="http://www.idpf.org/opf" version="3.0">'
                   '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Test</dc:title></metadata><manifest>'
                   '<item id="a" href="0.xhtml" media-type="application/xhtml+xml"/>'
                   '<item id="b" href="1.xhtml" media-type="application/xhtml+xml"/></manifest>'
                   '<spine><itemref idref="a"/><itemref idref="b"/></spine></package>')
        for i, c in enumerate(chapters):
            z.writestr(f'{i}.xhtml', f'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Test</title></head><body>{c}</body></html>')
    return data.getvalue()


def verify_chapter_retry(page, pages):
    # Simulate a failed chapter read and a retry without touching the source.
    page.evaluate("""async () => {
        const next = reader.sections[1], load = next.load
        await reader.goTo({index:0,anchor:()=>1})
        next.load = async () => { throw Error('offline') }
        try { await reader.next(); throw Error('missing failure') }
        catch(e) { if(e.message!=='offline') throw e }
        finally { next.load = load }
    }""")
    assert page.evaluate('visible().ids') == [p for p in pages if p['index'] == 0][-1]['ids']
    page.evaluate("reader.snap(1,0)")
    assert page.evaluate('visible().ids') == next(p for p in pages if p['index'] == 1)['ids']
    page.evaluate("reader.goTo({index:0,anchor:()=>0})")
    page.wait_for_function("reader.page===1 && reader.getContents()[0].overlayer")


def inspect_book(browser, fmt, width, size, rich=False, mode_switch=False, anchors=False):
    page = browser.new_page(viewport={'width': width, 'height': 740})
    page.set_default_timeout(6000)
    errors, marks = [], []
    page.on('pageerror', lambda e: errors.append(e.stack or str(e)))
    settings = dict(paper=READER['paper']['default'], zoom=1, font_size=size)
    prefs = dict(reader=READER, sheets=UI['sheets'], mode='pages', spread='auto',
                 location_protocol=1, selection_limit=UI['quick_translation']['max_chars'])
    addon = next(a for a in READER['addons'] if a['id'] == 'appearance')
    appearance = dict(
        values=dict(addon['defaults'], theme='paper', anchors=anchors),
        overrides={'anchors': True} if anchors else {},
        tokens={t['id']: {'color-surface': t['surface'], 'color-ink': t['ink'], 'color-muted': t['muted'], 'color-border': t['border']}
                for t in addon['themes'] if t.get('surface')},
    )

    def respond(route):
        req = route.request
        parsed = urlsplit(req.url)
        if parsed.scheme != 'http' or parsed.hostname != 'localhost':
            return route.continue_()
        path = parsed.path
        if path == '/api/source':
            return route.fulfill(body=fixture(fmt, rich=rich), content_type='application/octet-stream')
        if path.startswith('/api/'):
            if path == '/api/reader/preferences' and req.method == 'POST':
                prefs.update(req.post_data_json or {})
                return route.fulfill(json=prefs)
            if path.endswith('/annotations') and req.method == 'POST':
                mark = req.post_data_json
                marks[:] = [m for m in marks if m['anchor'] != mark['anchor']]
                marks.append({**mark, 'id': 'b'*32, 'book_id': BOOK})
            if path.endswith('/annotations/remove'):
                marks.clear()
            return route.fulfill(json={'/api/reader/preferences': prefs,
                                       '/api/reader/state': dict(settings=settings, seq=0, writer=None, overrides=[]),
                                       '/api/reader/appearance': appearance,
                                       '/api/reader/annotations': dict(marks=marks)}.get(path, {}))
        file = (ASSETS / path.lstrip('/')).resolve()
        if not file.is_relative_to(ASSETS.resolve()) or not file.is_file():
            return route.abort()
        return route.fulfill(path=file, content_type='text/javascript' if file.suffix in ('.js', '.mjs') else None)

    page.route('http://localhost/**', respond)
    page.add_init_script("""window.readyCount=0;
        addEventListener('bookbridge:content-ready',()=>readyCount++)""")
    url = f'http://localhost/reader/index.html?engine=foliate&kind=source&id={BOOK}&format={fmt}'
    if mode_switch:
        verify_throttled_start(browser, respond, url)
    page.goto(url)
    try:
        page.wait_for_function(
            "document.querySelector('#next').onclick && document.querySelector('foliate-view')?.renderer?.getContents?.()[0]?.overlayer",
            timeout=10000,
        )
    except Exception:
        print(errors, page.locator('#message').text_content())
        raise
    page.evaluate("""() => {
        window.reader=document.querySelector('foliate-view').renderer
        window.visible=()=>{
            const entry=reader.getContents()[0]
            const {doc,overlayer}=entry
            const frameEl=doc.defaultView.frameElement
            const frame=frameEl.getBoundingClientRect()
            const container=frameEl.parentElement.parentElement.getBoundingClientRect()
            const rect=overlayer.element.getBoundingClientRect()
            // Map textContent offsets so anchor-letter split spans still measure as whole words.
            const walk=doc.createTreeWalker(doc.body,4), nodes=[]
            let off=0
            for(let n;n=walk.nextNode();){nodes.push({n,s:off,e:off+n.data.length});off+=n.data.length}
            const locate=pos=>{const x=nodes.find(k=>pos>=k.s&&pos<k.e)||nodes[nodes.length-1];return [x.n,Math.max(0,Math.min(x.n.data.length,pos-x.s))]}
            const range=doc.createRange(), ids=[], clipped=[]
            for(const m of doc.body.textContent.matchAll(/word([0-9]+)/g)){
                const [sn,so]=locate(m.index), [en,eo]=locate(m.index+m[0].length-1)
                range.setStart(sn,so); range.setEnd(en,eo+1)
                const boxes=[...range.getClientRects()].filter(b=>b.width>0&&b.height>0)
                if(!boxes.length)continue
                const id=Number(m[1])
                const fullIn=boxes.every(b=>b.left+frame.left>=container.left-1 && b.right+frame.left<=container.right+1 && b.top+frame.top>=container.top-1 && b.bottom+frame.top<=container.bottom+1)
                const anyIn=boxes.some(b=>b.right+frame.left>container.left+0.5 && b.left+frame.left<container.right-0.5 && b.bottom+frame.top>container.top+0.5 && b.top+frame.top<container.bottom-0.5)
                if(fullIn){
                    ids.push(id)
                    if(ids.length===1)window.first=range.cloneRange()
                } else if(anyIn){
                    clipped.push(id)
                }
            }
            return {ids,clipped,offset:rect.left-frame.left,offsetTop:rect.top-frame.top,ow:rect.width,oh:rect.height,fw:frame.width,fh:frame.height,index:entry.index,page:reader.page,atEnd:reader.atEnd}
        }
    }""")
    page.wait_for_timeout(300)
    font = page.evaluate("""async () => {
        await document.fonts.ready
        const family = getComputedStyle(document.body).fontFamily
        if (!document.fonts.check('16px ' + family)) throw Error('UI font missing')
        return family
    }""")
    if width == 360:
        print('UI font', font, flush=True)
    pages = []
    for _ in range(COUNT):
        info = page.evaluate('visible()')
        if not pages:
            print(fmt, width, size, 'rich' if rich else '', 'anchors' if anchors else '',
                  'ready', page.evaluate('readyCount'), 'overlay offset', round(info['offset'], 2), flush=True)
        if not info['ids']:
            raise AssertionError((info, errors))
        pages.append(info)
        if info['ids'][-1] == COUNT - 1 or info['atEnd']:
            break
        page.evaluate("document.querySelector('#next').click()")
        page.wait_for_function(
            "last=>(reader.page!==last.page || reader.getContents()[0].index!==last.index)"
            " && reader.getContents()[0]?.overlayer && reader.getContents()[0]?.doc?.body",
            arg=info,
        )
        page.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r())))")
    seen = [n for item in pages for n in item['ids']]
    clipped = [n for item in pages for n in item['clipped']]
    print('pages', len(pages), 'words', len(seen), 'missing', len(set(range(COUNT)) - set(seen)),
          'clipped', len(clipped), errors, flush=True)
    assert seen == list(range(COUNT)), [(p['ids'][0], p['ids'][-1]) for p in pages]
    assert not clipped, clipped[:10]
    assert all(abs(item['offset']) < 1 and abs(item['offsetTop']) < 1 for item in pages)
    assert page.evaluate('readyCount') == 2
    assert pages[-1]['atEnd'], 'trailing blank pages after the last word'
    for item in reversed(pages[:-1]):
        page.evaluate("document.querySelector('#previous').click()")
        page.wait_for_function(
            "t=>reader.page===t.page && reader.getContents()[0].index===t.index && reader.getContents()[0]?.overlayer",
            arg=item,
        )
        page.evaluate("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r())))")
        assert page.evaluate('visible().ids') == item['ids']
    if width == 360:
        # Changing size partway through a chapter must keep the current word
        # visible and restore the original page count when the size is restored.
        page.evaluate("reader.next()")
        before = page.evaluate("visible()")
        word = before['ids'][0]
        count = page.evaluate('reader.pages')
        for button in ('larger', 'smaller'):
            page.evaluate("id=>document.getElementById(id).click()", button)
            page.wait_for_timeout(300)
            after = page.evaluate('visible()')
            assert word in after['ids'], (button, word, after)
        assert page.evaluate('reader.pages') == count
        assert after['ids'] == before['ids']
        verify_chapter_retry(page, pages)
    highlighted_word = page.evaluate("""() => {
        visible()
        const sel=first.startContainer.ownerDocument.getSelection()
        sel.removeAllRanges()
        sel.addRange(first)
        return first.toString()
    }""")
    assert page.locator('.selection-color').evaluate_all("items=>items.map(b=>b.dataset.color)") == [c['id'] for c in COLORS]
    page.locator('.selection-color').nth(1).click()
    page.wait_for_function("reader.getContents()[0].overlayer.element.querySelector('rect')")
    assert marks[0]['color'] == COLORS[1]['id']
    assert page.evaluate("document.querySelectorAll('.annotation-layer span').length") == 0
    if rich and not anchors:
        assert page.evaluate("reader.getContents()[0].overlayer.element.querySelectorAll('g rect').length") == 1
    page.evaluate("document.querySelector('#larger').click()")
    page.wait_for_timeout(300)
    x, y = page.evaluate("""expected => {
        visible()
        if(first.toString()!==expected)throw Error(`anchor jumped from ${expected} to ${first.toString()}`)
        const {doc,overlayer}=reader.getContents()[0], box=first.getBoundingClientRect()
        const frame=doc.defaultView.frameElement.getBoundingClientRect()
        const rect=overlayer.element.querySelector('rect').getBoundingClientRect()
        if(Math.abs(rect.left-frame.left-box.left)>1 || Math.abs(rect.top-frame.top-box.top)>1)throw Error('stale highlight')
        return [rect.left+rect.width/2,rect.top+rect.height/2]
    }""", highlighted_word)
    if mode_switch:
        for mode in ('vertical', 'pages'):
            page.evaluate("""m=>{const s=document.getElementById('readingMode');s.value=m;s.dispatchEvent(new Event('change'));}""", mode)
            page.wait_for_timeout(300)
        ov_check = page.evaluate("""() => {
            const {doc,overlayer}=reader.getContents()[0]
            const f=doc.defaultView.frameElement.getBoundingClientRect()
            const o=overlayer.element.getBoundingClientRect()
            return {dw:Math.abs(o.width-f.width), dh:Math.abs(o.height-f.height), dx:Math.abs(o.left-f.left), dy:Math.abs(o.top-f.top)}
        }""")
        assert max(ov_check.values()) < 1, ov_check
        x, y = page.evaluate("""() => {
            const rect=reader.getContents()[0].overlayer.element.querySelector('rect').getBoundingClientRect()
            return [rect.left+rect.width/2,rect.top+rect.height/2]
        }""")
    page.mouse.click(x, y)
    page.locator('.annotation-dialog textarea').fill('Test note')
    page.locator('.annotation-dialog .primary').click()
    page.locator('.annotation-card').wait_for()
    assert marks[0]['note'] == 'Test note'
    page.locator('.annotation-card button').first.click()
    page.locator('.annotation-dialog .destructive').click()
    page.wait_for_function("!reader.getContents()[0].overlayer.element.querySelector('rect')")
    if width == 360:
        page.evaluate("document.querySelector('.annotation-dialog').close()")
        verify_selection(page, marks, COLORS)
    if width == 360:
        # Consecutive section changes must not detach a document mid-paint.
        page.evaluate('''async () => {
            for (const index of [1,0,1,0]) await reader.goTo({index,anchor:()=>0})
        }''')
        page.evaluate("document.getElementById('searchToggle').click()")
        page.locator('#quickSearchInput').fill('word0002')
        page.locator('#quickSearchGo').click()
        hit = page.locator('#quickSearchResults button').first
        assert hit.locator('strong').inner_text(timeout=5000) == 'word0002'
        assert 'word0003' in hit.inner_text()
        assert hit.locator('strong').evaluate("e => e.getClientRects().length === 1")
        hit.click()
        page.wait_for_function("visible().ids.includes(2)")
        page.wait_for_function("reader.getContents()[0].overlayer.element.querySelector('rect')")
    assert not marks and not errors, errors
    page.close()

if __name__ == '__main__':
    name = sys.argv[1] if len(sys.argv) > 1 else 'chromium'
    exe = os.environ.get(f'PLAYWRIGHT_{name.upper()}_EXE') or None
    with sync_playwright() as pw:
        browser = getattr(pw, name).launch(executable_path=exe)
        for fmt in ('epub', 'fb2'):
            for width, size in [(360, 18), (768, 30), (1280, 16)]:
                inspect_book(browser, fmt, width, size)
        inspect_book(browser, 'epub', 1280, 18, rich=True, mode_switch=True)
        inspect_book(browser, 'epub', 1280, 20, rich=True, anchors=True)
        browser.close()
