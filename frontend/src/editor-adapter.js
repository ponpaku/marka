import { Annotation, Compartment, EditorState, Transaction } from "@codemirror/state";
import { EditorView, keymap, lineNumbers } from "@codemirror/view";
import { markdown } from "@codemirror/lang-markdown";
import { openSearchPanel, closeSearchPanel, search, searchKeymap } from "@codemirror/search";
import { getCodeMirrorPhrases } from "./i18n.js";

const programmaticEditAnnotation = Annotation.define();

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function normalizeReplaceSelection(selection, nextDocLength, currentDocLength = nextDocLength) {
  const fallbackHead = Math.min(currentDocLength, nextDocLength);
  const head = selection?.head ?? selection?.anchor ?? fallbackHead;
  const anchor = selection?.anchor ?? head;
  return {
    anchor: clamp(anchor, 0, nextDocLength),
    head: clamp(head, 0, nextDocLength),
  };
}

export function shouldPreserveScrollOnReplace(currentDocLength, nextDocLength) {
  return currentDocLength > 0 && nextDocLength > 0;
}

function toScrollContainerY(view, coords) {
  if (!coords) return null;
  const rect = view.scrollDOM.getBoundingClientRect();
  return coords.top - rect.top + view.scrollDOM.scrollTop;
}

function getPrimaryUserEvent(update) {
  for (let i = update.transactions.length - 1; i >= 0; i--) {
    const userEvent = update.transactions[i].annotation(Transaction.userEvent);
    if (typeof userEvent === "string" && userEvent.length > 0) {
      return userEvent;
    }
  }
  return null;
}

function mapUserEventToInputType(userEvent) {
  switch (userEvent) {
    case "input.paste":
      return "insertFromPaste";
    case "input.drop":
      return "insertFromDrop";
    case "input.complete":
      return "insertReplacementText";
    case "delete.cut":
      return "deleteByCut";
    case "undo":
      return "historyUndo";
    case "redo":
      return "historyRedo";
    default:
      break;
  }

  if (typeof userEvent !== "string" || userEvent.length === 0) {
    return "unknown";
  }
  if (userEvent.startsWith("delete")) return "deleteContentBackward";
  if (userEvent.startsWith("input")) return "insertText";
  return "unknown";
}

function isUserDrivenDocChange(userEvent) {
  return (
    typeof userEvent === "string" &&
    (
      userEvent.startsWith("input") ||
      userEvent.startsWith("delete") ||
      userEvent === "undo" ||
      userEvent === "redo" ||
      userEvent === "move.drop"
    )
  );
}

export function createEditorAdapter(host, { onUpdate } = {}) {
  const domListeners = new Map();
  const phrasesCompartment = new Compartment();
  const lineNumbersCompartment = new Compartment();
  const lineWrappingCompartment = new Compartment();
  let view = null;

  const toggleSearchPanel = (v) => {
    if (v.dom.querySelector(".cm-search")) {
      closeSearchPanel(v);
    } else {
      openSearchPanel(v);
    }
    return true;
  };

  const openReplacePanel = (v) => {
    openSearchPanel(v);
    requestAnimationFrame(() => {
      v.dom.querySelector('.cm-search input[name="replace"]')?.focus();
    });
    return true;
  };

  function dispatchDomEvent(type, event) {
    const listeners = domListeners.get(type);
    if (!listeners || listeners.size === 0) return false;
    for (const listener of listeners) {
      listener.call(view?.contentDOM ?? host, event);
    }
    return event.defaultPrevented;
  }

  const domBridge = EditorView.domEventHandlers({
    keydown(event) {
      return dispatchDomEvent("keydown", event);
    },
    paste(event) {
      return dispatchDomEvent("paste", event);
    },
    beforeinput(event) {
      return dispatchDomEvent("beforeinput", event);
    },
    input(event) {
      return dispatchDomEvent("input", event);
    },
    focus(event) {
      dispatchDomEvent("focus", event);
      return false;
    },
    blur(event) {
      dispatchDomEvent("blur", event);
      return false;
    },
    pointerdown(event) {
      dispatchDomEvent("pointerdown", event);
      return false;
    },
    wheel(event) {
      dispatchDomEvent("wheel", event);
      return false;
    },
  });

  view = new EditorView({
    parent: host,
    state: EditorState.create({
      doc: "",
      extensions: [
        markdown(),
        phrasesCompartment.of(EditorState.phrases.of(getCodeMirrorPhrases())),
        lineNumbersCompartment.of(lineNumbers()),
        lineWrappingCompartment.of(EditorView.lineWrapping),
        search({ top: true }),
        keymap.of([
          { key: "Mod-f", run: toggleSearchPanel },
          { key: "Mod-h", run: openReplacePanel },
          ...searchKeymap,
        ]),
        domBridge,
        EditorView.updateListener.of((update) => {
          if (typeof onUpdate === "function") {
            const userEvent = getPrimaryUserEvent(update);
            const snapshot = update.docChanged
              ? {
                  value: update.state.doc.toString(),
                  start: update.state.selection.main.from,
                  end: update.state.selection.main.to,
                }
              : null;
            onUpdate({
              update,
              userEvent,
              inputType: mapUserEventToInputType(userEvent),
              snapshot,
              isProgrammaticDocChange: (
                update.docChanged &&
                update.transactions.some((tr) => tr.annotation(programmaticEditAnnotation) === true)
              ),
              isUserDrivenDocChange: (
                update.docChanged &&
                !update.transactions.some((tr) => tr.annotation(programmaticEditAnnotation) === true) &&
                (
                  isUserDrivenDocChange(userEvent) ||
                  userEvent == null
                )
              ),
            });
          }
        }),
      ],
    }),
  });

  const adapter = {
    view,
    dom: view.dom,
    scrollDOM: view.scrollDOM,
    contentDOM: view.contentDOM,
    focus() {
      view.focus();
    },
    openSearch() {
      toggleSearchPanel(view);
    },
    addEventListener(type, listener, options) {
      if (type === "scroll") {
        view.scrollDOM.addEventListener(type, listener, options);
        return;
      }
      if (!domListeners.has(type)) {
        domListeners.set(type, new Set());
      }
      domListeners.get(type).add(listener);
    },
    removeEventListener(type, listener, options) {
      if (type === "scroll") {
        view.scrollDOM.removeEventListener(type, listener, options);
        return;
      }
      domListeners.get(type)?.delete(listener);
    },
    setSelectionRange(start, end = start) {
      const docLength = view.state.doc.length;
      view.dispatch({
        selection: {
          anchor: clamp(start, 0, docLength),
          head: clamp(end, 0, docLength),
        },
        annotations: [
          Transaction.addToHistory.of(false),
          programmaticEditAnnotation.of(true),
        ],
      });
    },
    replaceAll(text, { addToHistory = false, selection } = {}) {
      const nextText = typeof text === "string" ? text : "";
      const docLength = view.state.doc.length;
      const nextSelection = normalizeReplaceSelection(selection, nextText.length, docLength);
      const shouldPreserveScroll = shouldPreserveScrollOnReplace(docLength, nextText.length);
      const effects = shouldPreserveScroll ? view.scrollSnapshot() : [];
      view.dispatch({
        changes: { from: 0, to: docLength, insert: nextText },
        selection: nextSelection,
        effects,
        annotations: [
          Transaction.addToHistory.of(addToHistory),
          programmaticEditAnnotation.of(true),
        ],
        scrollIntoView: false,
      });
      if (!shouldPreserveScroll) {
        view.scrollDOM.scrollTop = 0;
      }
    },
    posToY(pos, side = 1) {
      const safePos = clamp(pos, 0, view.state.doc.length);
      const coords = view.coordsAtPos(safePos, side) ?? view.coordsAtPos(safePos, side === 1 ? -1 : 1);
      return toScrollContainerY(view, coords);
    },
    measureRange(from, to = from) {
      const docLength = view.state.doc.length;
      const safeFrom = clamp(from, 0, docLength);
      const safeTo = clamp(to, safeFrom, docLength);
      const startCoords = view.coordsAtPos(safeFrom, 1) ?? view.coordsAtPos(safeFrom, -1);
      let endPos = safeTo;
      while (endPos > safeFrom) {
        const char = view.state.doc.sliceString(endPos - 1, endPos);
        if (char !== "\n" && char !== "\r") break;
        endPos--;
      }
      const measuredEndPos = endPos > safeFrom ? endPos - 1 : safeFrom;
      const endCoords =
        view.coordsAtPos(clamp(measuredEndPos, safeFrom, docLength), -1) ??
        view.coordsAtPos(clamp(measuredEndPos, safeFrom, docLength), 1);
      let start = toScrollContainerY(view, startCoords);
      let end = endCoords ? (() => {
        const rect = view.scrollDOM.getBoundingClientRect();
        return endCoords.bottom - rect.top + view.scrollDOM.scrollTop;
      })() : null;

      if (start == null || end == null) {
        const startBlock = view.lineBlockAt(safeFrom);
        const endBlock = view.lineBlockAt(clamp(measuredEndPos, safeFrom, docLength));
        const documentOffset = view.documentPadding.top;
        start ??= documentOffset + startBlock.top;
        end ??= documentOffset + endBlock.bottom;
      }
      return {
        start,
        end: Math.max(start + 1, end),
        height: Math.max(1, end - start),
      };
    },
    posAtViewportY(viewportY) {
      const rect = view.scrollDOM.getBoundingClientRect();
      const probeX = rect.left + Math.min(80, Math.max(12, rect.width * 0.2));
      const probeY = rect.top + clamp(viewportY, 0, rect.height);
      const pos = view.posAtCoords({ x: probeX, y: probeY });
      return pos ?? view.state.selection.main.head;
    },
    isPosVisible(pos) {
      const safePos = clamp(pos, 0, view.state.doc.length);
      const coords = view.coordsAtPos(safePos, 1) ?? view.coordsAtPos(safePos, -1);
      if (!coords) return false;
      const rect = view.scrollDOM.getBoundingClientRect();
      return coords.top >= rect.top && coords.bottom <= rect.bottom;
    },
    scrollToAbsoluteY(docY, viewportOffset = 0) {
      const nextTop = Math.max(0, docY - viewportOffset);
      view.scrollDOM.scrollTop = nextTop;
    },
    getLineCount() {
      return view.state.doc.lines;
    },
    setPhrases(phrases = {}) {
      view.dispatch({
        effects: phrasesCompartment.reconfigure(EditorState.phrases.of(phrases)),
      });
    },
    setLineNumbersVisible(visible) {
      view.dispatch({
        effects: lineNumbersCompartment.reconfigure(visible ? lineNumbers() : []),
      });
    },
    setLineWrappingEnabled(enabled) {
      view.dispatch({
        effects: lineWrappingCompartment.reconfigure(enabled ? EditorView.lineWrapping : []),
      });
    },
  };

  Object.defineProperties(adapter, {
    value: {
      get() {
        return view.state.doc.toString();
      },
      set(text) {
        adapter.replaceAll(text, { addToHistory: false, selection: { anchor: 0, head: 0 } });
      },
    },
    selectionStart: {
      get() {
        return view.state.selection.main.from;
      },
      set(pos) {
        adapter.setSelectionRange(pos, view.state.selection.main.to);
      },
    },
    selectionEnd: {
      get() {
        return view.state.selection.main.to;
      },
      set(pos) {
        adapter.setSelectionRange(view.state.selection.main.from, pos);
      },
    },
    scrollTop: {
      get() {
        return view.scrollDOM.scrollTop;
      },
      set(value) {
        view.scrollDOM.scrollTop = value;
      },
    },
    scrollHeight: {
      get() {
        return view.scrollDOM.scrollHeight;
      },
    },
    clientHeight: {
      get() {
        return view.scrollDOM.clientHeight;
      },
    },
  });

  return adapter;
}
