// Insert in the client factory after React is defined; no imports or HTML parsing.
// This intentionally supports only bold, italic and unordered lists.
function RichTextEditor({ value, onChange, disabled, ariaLabel, t }) {
  const editorRef = React.useRef(null)
  const lastValue = React.useRef(null)
  const composing = React.useRef(false)
  const savedRange = React.useRef(null)
  const text = typeof value === 'string' ? value : ''

  function fill(root, source) {
    const doc = root.ownerDocument
    root.replaceChildren()
    let list = null
    function appendInline(parent, str) {
      const pattern = /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g
      let match, offset = 0
      while ((match = pattern.exec(str))) {
        parent.appendChild(doc.createTextNode(str.slice(offset, match.index)))
        const span = doc.createElement(match[1] ? 'strong' : 'em')
        span.textContent = match[1] || match[2]
        parent.appendChild(span)
        offset = pattern.lastIndex
      }
      parent.appendChild(doc.createTextNode(str.slice(offset)))
    }
    source.split('\n').forEach(line => {
      const item = /^[-*+] (.*)$/.exec(line)
      if (item) {
        if (!list) { list = doc.createElement('ul'); root.appendChild(list) }
        const li = doc.createElement('li'); appendInline(li, item[1]); list.appendChild(li)
      } else {
        list = null
        const div = doc.createElement('div'); appendInline(div, line)
        if (!line) div.appendChild(doc.createElement('br'))
        root.appendChild(div)
      }
    })
  }

  function serialize(root) {
    function inline(node) {
      if (node.nodeType === 3) return node.nodeValue || ''
      if (node.nodeType !== 1) return ''
      const tag = node.tagName.toLowerCase()
      if (tag === 'br') return '\n'
      const content = Array.from(node.childNodes, inline).join('')
      if (!content) return ''
      if (tag === 'strong' || tag === 'b') return '**' + content + '**'
      if (tag === 'em' || tag === 'i') return '*' + content + '*'
      return content
    }
    function lineContent(node) {
      // Browser uses a sole BR as an empty block placeholder.
      if (node.childNodes.length === 1 && node.firstChild.nodeName === 'BR') return ''
      return Array.from(node.childNodes, inline).join('')
    }
    const lines = []
    let loose = ''
    function flush() { if (loose) { lines.push(loose); loose = '' } }
    for (const node of Array.from(root.childNodes)) {
      if (node.nodeType === 1) {
        const tag = node.tagName.toLowerCase()
        if (tag === 'ul' || tag === 'ol') {
          flush()
          for (const child of Array.from(node.children)) {
            if (child.tagName.toLowerCase() === 'li') lines.push('- ' + lineContent(child))
          }
          continue
        }
        if (tag === 'div' || tag === 'p') { flush(); lines.push(lineContent(node)); continue }
        if (tag === 'br') { lines.push(loose); loose = ''; continue }
      }
      loose += inline(node)
    }
    flush()
    return lines.join('\n')
  }

  React.useEffect(() => {
    const root = editorRef.current
    if (!root || composing.current || text === lastValue.current) return
    fill(root, text)
    savedRange.current = null
    lastValue.current = text
  }, [text])

  function emit() {
    if (disabled || composing.current || !editorRef.current) return
    const next = serialize(editorRef.current)
    if (next === lastValue.current) return
    lastValue.current = next
    if (typeof onChange === 'function') onChange(next)
  }
  function command(name) {
    const root = editorRef.current
    if (disabled || !root) return
    root.focus()
    const selection = root.ownerDocument.getSelection()
    const range = savedRange.current
    if (selection && range && root.contains(range.commonAncestorContainer)) {
      selection.removeAllRanges()
      selection.addRange(range)
    }
    savedRange.current = null
    root.ownerDocument.execCommand(name, false, null)
    emit()
  }
  function paste(event) {
    event.preventDefault()
    if (disabled) return
    const plain = event.clipboardData.getData('text/plain')
    // insertText never interprets clipboard contents as HTML.
    event.currentTarget.ownerDocument.execCommand('insertText', false, plain)
    emit()
  }
  const style = { color: 'inherit', background: 'transparent', border: '1px solid currentColor', borderRadius: 4, padding: '3px 8px', font: 'inherit', cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.5 : 0.8 }
  const buttons = [
    ['bold', t('bold'), React.createElement('strong', null, 'B')],
    ['italic', t('italic'), React.createElement('em', null, 'I')],
    ['insertUnorderedList', t('list'), '•'], 
  ].map(([name, label, content]) => React.createElement('button', {
    key: name, type: 'button', disabled: !!disabled, 'aria-label': label, title: label, style,
    onMouseDown: e => e.preventDefault(), onClick: () => command(name),
  }, content))
  return React.createElement('div', { style: { display: 'grid', gap: 6, minWidth: 0, color: 'inherit' } },
    React.createElement('div', { role: 'toolbar', 'aria-label': `${ariaLabel || ''} ${t('editorToolbar')}`, style: { display: 'flex', gap: 5, flexWrap: 'wrap' } }, buttons),
    React.createElement('div', {
      ref: editorRef, role: 'textbox', 'aria-label': ariaLabel || 'Rich text editor', 'aria-multiline': true,
      'aria-disabled': !!disabled, contentEditable: !disabled, suppressContentEditableWarning: true,
      onInput: emit, onPaste: paste,
      onBlur: event => {
        const selection = event.currentTarget.ownerDocument.getSelection()
        if (selection && selection.rangeCount && event.currentTarget.contains(selection.getRangeAt(0).commonAncestorContainer)) {
          savedRange.current = selection.getRangeAt(0).cloneRange()
        }
      },
      onDrop: e => e.preventDefault(),
      onCompositionStart: () => { composing.current = true },
      onCompositionEnd: () => { composing.current = false; emit() },
      style: { boxSizing: 'border-box', width: '100%', minHeight: 112, color: 'inherit', background: 'transparent', border: '1px solid var(--dsw-alias-border-primary, rgba(127,127,127,.3))', borderRadius: 4, padding: 8, font: 'inherit', lineHeight: 1.4, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', overflow: 'auto', opacity: disabled ? 0.6 : 1 },
    }))
}
