import { Plugin, PluginKey, TextSelection } from "prosemirror-state"

// Double-click inside a code block grows the selection by structure instead of
// by word: first the clicked LINE, then (when that line is already exactly
// selected) the whole block's contents.
export function createCodeBlockSelectPlugin() {
  return new Plugin({
    key: new PluginKey("inb4doc-code-block-select"),
    props: {
      handleDoubleClick(view, pos, event) {
        if (event.button > 0) return false
        const { state } = view
        const $pos = state.doc.resolve(pos)
        if ($pos.parent.type.name !== "codeBlock") return false

        const blockStart = $pos.start()
        const blockEnd = $pos.end()
        const text = $pos.parent.textContent
        const offset = pos - blockStart
        const lineStart = text.lastIndexOf("\n", offset - 1) + 1
        const nl = text.indexOf("\n", offset)
        const lineEnd = nl === -1 ? text.length : nl
        const from = blockStart + lineStart
        const to = blockStart + lineEnd

        const sel = state.selection
        const lineIsSelected = sel.from === from && sel.to === to
        const next = lineIsSelected
          ? TextSelection.create(state.doc, blockStart, blockEnd)
          : TextSelection.create(state.doc, from, to)
        view.dispatch(state.tr.setSelection(next))
        return true
      },
    },
  })
}
