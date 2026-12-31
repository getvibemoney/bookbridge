"""Native text selection and edit cycle for the synthetic EPUB / FB2 fixtures."""


def verify_throttled_start(browser, respond, url):
    probe = browser.new_page()
    probe.route('http://localhost/**', respond)
    probe.add_init_script("window.requestAnimationFrame=()=>0")
    try:
        probe.goto(url)
        probe.wait_for_function("document.querySelector('foliate-view')?.renderer?.getContents()[0]?.doc?.body?.innerText.includes('word0000')",
                                polling=50, timeout=10000)
    finally:
        probe.close()


def verify_selection(page, marks, colors):
    page.evaluate("reader.next()")
    page.wait_for_timeout(350)
    # Use an unobstructed line, away from the floating toolbar and bookmark.
    word, points = page.evaluate("""() => {
        const {doc}=reader.getContents()[0]
        const frame=doc.defaultView.frameElement.getBoundingClientRect()
        const range=doc.createRange(), walk=doc.createTreeWalker(doc.body,4)
        for(let n;n=walk.nextNode();){
            for(const m of n.data.matchAll(/word([0-9]+) word[0-9]+/g)){
                range.setStart(n,m.index)
                range.setEnd(n,m.index+m[0].length)
                const boxes=[...range.getClientRects()]
                if(boxes.length!==1)continue
                const r=boxes[0], x=frame.left+r.left, y=frame.top+r.top+r.height/2
                if(x>0 && x+r.width<innerWidth && y>innerHeight/4 && y<innerHeight/2)
                    return [Number(m[1]),[[x,x+r.width,y]]]
            }
        }
        throw Error('No visible line for selection')
    }""")
    quote = f'word{word:04} word{word + 1:04}'
    page.mouse.move(points[0][0]+1, points[0][2])
    page.mouse.down()
    page.mouse.move(points[-1][1]-1, points[-1][2], steps=12)
    page.mouse.up()
    page.locator('.selection-color').first.click()
    page.wait_for_function("reader.getContents()[0].overlayer.element.querySelector('rect')")
    assert len(marks) == 1 and marks[0]['anchor']['quote'] == quote, marks

    def open_note():
        x, y = page.evaluate("""() => {
            visible()
            const {doc,overlayer}=reader.getContents()[0]
            const frame=doc.defaultView.frameElement.getBoundingClientRect()
            const rect=overlayer.element.querySelector('rect').getBoundingClientRect()
            return [rect.left+rect.width/2,rect.top+rect.height/2]
        }""")
        page.mouse.click(x, y)
        assert page.locator('.annotation-dialog blockquote').inner_text() == quote

    open_note()
    page.locator('.annotation-dialog .annotation-color').last.click()
    page.locator('.annotation-dialog textarea').fill('Проверка')
    page.locator('.annotation-dialog .primary').click()
    page.locator('.annotation-card').wait_for()
    assert len(marks) == 1 and marks[0]['color'] == colors[-1]['id']
    page.evaluate("document.querySelector('.annotation-dialog').close()")
    for action in ('larger', 'smaller', 'next', 'previous'):
        page.evaluate("id=>document.getElementById(id).click()", action)
        page.wait_for_timeout(320)
        info = page.evaluate('visible()')
        assert (word in info['ids']) == (action != 'next'), (word, action, info)
        assert page.evaluate("""() => {
            const groups=reader.getContents()[0].overlayer.element.querySelectorAll('g')
            return groups.length===1 && !document.querySelector('.annotation-layer span')
        }""")
    open_note()
    assert page.locator('.annotation-dialog textarea').input_value() == 'Проверка'
    page.locator('.annotation-dialog .destructive').click()
    page.wait_for_function("!reader.getContents()[0].overlayer.element.querySelector('rect')")

    # Zoom around the same line. Keeping only the page start would lose the word.
    page.evaluate("""([left,right,y])=>{
        const {doc}=reader.getContents()[0]
        const frame=doc.defaultView.frameElement.getBoundingClientRect()
        const x=left+(right-left)/4
        const send=(type,gap)=>{
            const event=new Event(type,{bubbles:true,cancelable:true})
            const touches=gap?[-1,1].map(i=>({clientX:x-frame.left+i*gap,clientY:y-frame.top})):[]
            Object.defineProperty(event,'touches',{value:touches})
            doc.dispatchEvent(event)
        }
        send('touchstart',20)
        send('touchmove',48)
        send('touchend',0)
    }""", points[0])
    page.wait_for_function("parseFloat(getComputedStyle(reader.getContents()[0].doc.body).fontSize)>18")
    page.wait_for_timeout(320)
    assert word in page.evaluate('visible().ids'), 'Pinch lost the word under the fingers'
