import morphdom from "morphdom";
import "./style.css";
import { pickOpenPath, readDocumentText, actionSave, actionPickSaveAsPath } from "./file-ops.js";
import { scheduleSave, cancelScheduledSave, clearSnapshot, checkRestore } from "./autosave.js";
import { t, applyTranslations, renderHelp, getLang, getCodeMirrorPhrases, setLang } from "./i18n.js";
import { loadSavedStyle, initPreviewStylePanel, refreshPreviewStylePanel } from "./preview-style.js";
import { ask } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { readTextFile } from "@tauri-apps/plugin-fs";
import { startWatching, stopWatching, suppressNextChange, clearSuppression, setExternalChangeHandler } from "./file-watcher.js";
import { initSidebar, updateTOC, addToRecentFiles, refreshSidebarTranslations } from "./sidebar.js";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  queueBlockingDialog,
  queueDialog,
  runDialogFlow,
} from "./dialog-queue.js";
import { createEditorAdapter } from "./editor-adapter.js";
import { renderPreviewWithMap } from "./preview-renderer.js";
import { createScrollSync } from "./scroll-sync.js";
import {
  shouldRunInteractiveOpenFlow,
  shouldShowExternalConflictPrompt,
  shouldShowRestorePrompt,
} from "./dialog-flow-logic.js";
import { FONT_SIZE_RANGE, loadSettings, normalizeSettings, saveSettings } from "./settings.js";
import {
  classifyDocumentSize,
  getNativeEditCoalesceWindowMs,
  getPreviewDelayMs,
  getTypingPreviewSyncSource,
  trimHistoryStack,
} from "./perf-policy.js";
import {
  findListContext,
  findParentListItem,
  findPreviousOrderedNumberAtIndent,
  getTableCellRanges,
  isCoalescibleNativeEditType,
  isEmptyTableRow,
  resolveTableTabTarget,
  shouldCoalesceNativeEdit,
  toggleListLinesAtIndent,
  normalizeListIndentWidth,
  parseListLine,
} from "./editor-logic.js";

// --- DOM Elements ---
const editorHost = document.getElementById("editor");
const preview = document.getElementById("preview-pane");
const status = document.getElementById("status");
const helpToggle = document.getElementById("help-toggle");
const helpPanel = document.getElementById("help-panel");
const btnNew = document.getElementById("btn-new");
const btnOpen = document.getElementById("btn-open");
const btnSave = document.getElementById("btn-save");
const btnSaveAs = document.getElementById("btn-save-as");
const themeToggle = document.getElementById("theme-toggle");
const btnSettings = document.getElementById("btn-settings");
const btnExport = document.getElementById("btn-export");
const exportDropdown = document.getElementById("export-dropdown");
const exportDocxBtn = document.getElementById("export-docx");
const exportTxtBtn = document.getElementById("export-txt");
const exportPdfBtn = document.getElementById("export-pdf");
const exportHtmlBtn = document.getElementById("export-html");
const exportPrintBtn = document.getElementById("export-print");
const editorPane = document.getElementById("editor-pane");
const btnSearch = document.getElementById("btn-search");
const editorCharCount = document.getElementById("editor-char-count");
const settingsModal = document.getElementById("settings-modal");
const settingsClose = document.getElementById("settings-close");
const settingsDisplayFont = document.getElementById("settings-display-font");
const settingsFontSize = document.getElementById("settings-font-size");
const settingsFontSizeValue = document.getElementById("settings-font-size-value");
const settingsLanguage = document.getElementById("settings-language");
const settingsLineNumbers = document.getElementById("settings-line-numbers");
const settingsLineWrapping = document.getElementById("settings-line-wrapping");

let scrollSync = null;
let currentPreviewSegments = [];
let suppressEditorSyncUntil = 0;
let lastPreviewHtml = "";
let appSettings = loadSettings();
let availableDisplayFonts = [];
let exportModulePromise = null;
let exportModalPromise = null;
let scheduledPreviewTimeout = 0;
let scheduledPreviewIdle = 0;
let scheduledPreviewState = null;
let fileOpenListenerReady = false;
let fileOpenQueue = [];
let fileOpenInFlight = null;
let latestFileOpenRequestId = 0;
let latestInteractiveOpenFlowId = 0;
let activeFileSwitchCount = 0;
let latestExternalChangeRequestId = 0;
let pendingExternalChangePath = null;
let externalChangeInFlight = false;
let activeExternalConflictPath = null;
let pendingPreviewFrame = 0;
let pendingPreviewState = null;
let latestPreviewRequestId = 0;

const canUseIdleCallback = typeof window.requestIdleCallback === "function";
const cancelIdleCallbackCompat = (id) => {
  if (!id || typeof window.cancelIdleCallback !== "function") return;
  window.cancelIdleCallback(id);
};

const previewPerf = {
  samples: [],
  record(sample) {
    this.samples.push(sample);
    if (this.samples.length > 40) this.samples.shift();
  },
  snapshot() {
    if (this.samples.length === 0) {
      return {
        sampleCount: 0,
        averageRenderMs: 0,
        averagePatchMs: 0,
        averageTotalMs: 0,
        maxTotalMs: 0,
      };
    }
    const totals = this.samples.reduce((acc, sample) => {
      acc.render += sample.renderMs;
      acc.patch += sample.patchMs;
      acc.total += sample.totalMs;
      acc.maxTotal = Math.max(acc.maxTotal, sample.totalMs);
      return acc;
    }, { render: 0, patch: 0, total: 0, maxTotal: 0 });
    return {
      sampleCount: this.samples.length,
      averageRenderMs: totals.render / this.samples.length,
      averagePatchMs: totals.patch / this.samples.length,
      averageTotalMs: totals.total / this.samples.length,
      maxTotalMs: totals.maxTotal,
      last: this.samples[this.samples.length - 1],
    };
  },
  clear() {
    this.samples.length = 0;
  },
};

window.__MARKA_PERF__ = previewPerf;

function suppressEditorAutoSync(durationMs = 180) {
  suppressEditorSyncUntil = performance.now() + durationMs;
}

function isEditorAutoSyncSuppressed() {
  return performance.now() < suppressEditorSyncUntil;
}

function updateEditorPlaceholderState() {
  if (!editorPane) return;
  editorPane.dataset.placeholder = t("editor.placeholder");
  editorPane.dataset.hasContent = editor.value.length > 0 ? "true" : "false";
}

function updateEditorFooter() {
  if (!editorCharCount) return;
  editorCharCount.textContent = t("footer.charCount", editor.value.length.toLocaleString());
}

function toCssFontStack(fontName, fallback = "sans-serif") {
  if (typeof fontName !== "string" || fontName.trim().length === 0) {
    return fallback;
  }
  const escaped = fontName.trim().replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}", ${fallback}`;
}

function renderDisplayFontOptions() {
  if (!settingsDisplayFont) return;

  const fonts = Array.from(new Set([appSettings.displayFont, ...availableDisplayFonts]))
    .filter((font) => typeof font === "string" && font.trim().length > 0)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));

  settingsDisplayFont.replaceChildren();
  for (const font of fonts) {
    const option = document.createElement("option");
    option.value = font;
    option.textContent = font;
    settingsDisplayFont.append(option);
  }

  settingsDisplayFont.value = appSettings.displayFont;
}

async function loadInstalledFonts() {
  try {
    const fonts = await invoke("get_installed_fonts");
    availableDisplayFonts = Array.isArray(fonts)
      ? fonts.filter((font) => typeof font === "string" && font.trim().length > 0)
      : [];
  } catch (err) {
    console.error("Failed to load installed fonts:", err);
    availableDisplayFonts = [];
  }
  renderDisplayFontOptions();
}

async function drainPendingFileQueueFromBackend() {
  while (true) {
    let filePath = null;
    try {
      filePath = await invoke("take_pending_file");
    } catch (err) {
      console.error("take_pending_file failed:", err);
      return;
    }
    if (!filePath) return;
    latestInteractiveOpenFlowId += 1;
    fileOpenQueue.push(filePath);
  }
}

function syncSettingsControls() {
  renderDisplayFontOptions();
  if (settingsFontSize) settingsFontSize.value = String(appSettings.fontSize);
  if (settingsFontSizeValue) settingsFontSizeValue.textContent = `${appSettings.fontSize}px`;
  if (settingsLanguage) settingsLanguage.value = appSettings.uiLanguage;
  if (settingsLineNumbers) settingsLineNumbers.checked = appSettings.showLineNumbers;
  if (settingsLineWrapping) settingsLineWrapping.checked = appSettings.lineWrapping;
}

function refreshLanguageDependentUi() {
  applyTranslations();
  renderHelp();
  refreshSidebarTranslations(editor.value);
  refreshPreviewStylePanel();
  updateEditorPlaceholderState();
  updateEditorFooter();
  updateTitle();
}

function applySettings(nextSettings, { persist = true } = {}) {
  appSettings = persist
    ? saveSettings(nextSettings)
    : normalizeSettings({ ...appSettings, ...nextSettings });

  const previousLang = getLang();
  setLang(appSettings.uiLanguage, { persist: false });
  editor.setPhrases(getCodeMirrorPhrases());
  editor.setLineNumbersVisible(appSettings.showLineNumbers);
  editor.setLineWrappingEnabled(appSettings.lineWrapping);
  document.documentElement.style.setProperty("--editor-font-family", toCssFontStack(appSettings.displayFont, "monospace"));
  document.documentElement.style.setProperty("--preview-font-family", toCssFontStack(appSettings.displayFont, "sans-serif"));
  document.documentElement.style.setProperty("--editor-font-size", `${appSettings.fontSize}px`);
  syncSettingsControls();

  if (previousLang !== appSettings.uiLanguage) {
    refreshLanguageDependentUi();
  }

  requestAnimationFrame(() => {
    scrollSync?.invalidatePreviewMeasurements();
    scrollSync?.scheduleFromActivePane();
  });
}

function openSettingsModal() {
  settingsModal?.classList.add("open");
}

function closeSettingsModal() {
  settingsModal?.classList.remove("open");
}

function loadExportModule() {
  exportModulePromise ??= import("./export.js");
  return exportModulePromise;
}

function loadExportModalModule() {
  exportModalPromise ??= import("./export-modal.js");
  return exportModalPromise;
}

const editor = createEditorAdapter(editorHost, {
  onUpdate({ update, inputType, snapshot, isProgrammaticDocChange }) {
    updateEditorPlaceholderState();
    updateEditorFooter();
    if (update.docChanged && !isProgrammaticDocChange) {
      const resolvedInputType = resolveNativeInputType(inputType);
      handleNativeInputChange({ inputType: resolvedInputType, snapshot });
      return;
    }
    if (!scrollSync) return;
    if (update.selectionSet && !update.docChanged) {
      scrollSync.setActivePane("editor");
      scrollSync.scheduleFromEditor("selection");
    }
  },
});

// --- App State ---
export const state = {
  currentPath: null,
  dirty: false,
  lastSavedAt: null,
};

const undoStack = [];
const redoStack = [];
let lastKnownSnapshot = null;
let cleanValue = "";
let nativeEditGroup = null;
let pendingInputType = "unknown";

function resolveNativeInputType(fallbackInputType = "unknown") {
  if (typeof fallbackInputType === "string" && fallbackInputType.length > 0) {
    if (
      fallbackInputType !== "unknown" &&
      fallbackInputType !== "insertText" &&
      fallbackInputType !== "deleteContentBackward"
    ) {
      return fallbackInputType;
    }
  }
  if (typeof pendingInputType === "string" && pendingInputType.length > 0 && pendingInputType !== "unknown") {
    return pendingInputType;
  }
  if (typeof fallbackInputType === "string" && fallbackInputType.length > 0) {
    return fallbackInputType;
  }
  return "unknown";
}

function setPendingInputType(inputType) {
  pendingInputType = inputType;
  queueMicrotask(() => {
    if (pendingInputType === inputType) {
      pendingInputType = "unknown";
    }
  });
}

function getDocumentProfile(text = editor.value) {
  return classifyDocumentSize(text, editor.getLineCount());
}

function captureEditorSnapshot() {
  return {
    value: editor.value,
    start: editor.selectionStart,
    end: editor.selectionEnd,
  };
}

function cloneSnapshot(snapshot) {
  return {
    value: snapshot.value,
    start: snapshot.start,
    end: snapshot.end,
  };
}

function applyEditorSnapshot(snapshot) {
  editor.value = snapshot.value;
  const maxPos = snapshot.value.length;
  editor.selectionStart = Math.min(snapshot.start, maxPos);
  editor.selectionEnd = Math.min(snapshot.end, maxPos);
}

function pushHistory(stack, snapshot, referenceText = snapshot?.value ?? editor.value) {
  if (stack.length > 0 && stack[stack.length - 1].value === snapshot.value) {
    stack[stack.length - 1] = cloneSnapshot(snapshot);
    return;
  }
  stack.push(cloneSnapshot(snapshot));
  trimHistoryStack(stack, referenceText);
}

function resetEditorHistory() {
  undoStack.length = 0;
  redoStack.length = 0;
  lastKnownSnapshot = captureEditorSnapshot();
  nativeEditGroup = null;
  pendingInputType = "unknown";
}

function commitProgrammaticEdit(beforeSnapshot) {
  const currentSnapshot = captureEditorSnapshot();
  if (currentSnapshot.value === beforeSnapshot.value) {
    lastKnownSnapshot = currentSnapshot;
    return false;
  }
  pushHistory(undoStack, beforeSnapshot, currentSnapshot.value);
  redoStack.length = 0;
  lastKnownSnapshot = currentSnapshot;
  nativeEditGroup = null;
  updatePreview();
  markDirty();
  return true;
}

function handleNativeInputChange(e) {
  const currentSnapshot = e?.snapshot ?? captureEditorSnapshot();
  const documentProfile = getDocumentProfile(currentSnapshot.value);
  const inputType =
    typeof e?.inputType === "string" && e.inputType.length > 0
      ? e.inputType
      : pendingInputType;

  if (lastKnownSnapshot && currentSnapshot.value !== lastKnownSnapshot.value) {
    const now = Date.now();
    if (inputType === "historyUndo" || inputType === "historyRedo") {
      // Native history events are handled by beforeinput routing when possible.
      // Avoid treating them as normal edits and corrupting custom undo/redo stacks.
      pendingInputType = "unknown";
      lastKnownSnapshot = currentSnapshot;
      nativeEditGroup = null;
      updatePreview();
      markDirty();
      return;
    }
    const coalesceWindowMs = getNativeEditCoalesceWindowMs(documentProfile);
    const canCoalesce = shouldCoalesceNativeEdit(
      nativeEditGroup,
      inputType,
      now - (nativeEditGroup?.lastAt || 0),
      coalesceWindowMs,
    );
    if (!canCoalesce) {
      pushHistory(undoStack, lastKnownSnapshot, currentSnapshot.value);
      redoStack.length = 0;
      nativeEditGroup = {
        inputType,
        lastAt: now,
      };
    } else {
      nativeEditGroup.lastAt = now;
    }
  }
  pendingInputType = "unknown";
  lastKnownSnapshot = currentSnapshot;
  if (inputType === "unknown" || !isCoalescibleNativeEditType(inputType)) {
    updatePreview();
  } else {
    schedulePreviewUpdate("input");
  }
  markDirty();
}

function handleUndo() {
  if (undoStack.length === 0) return false;
  const currentSnapshot = captureEditorSnapshot();
  const previousSnapshot = undoStack.pop();
  pushHistory(redoStack, currentSnapshot, previousSnapshot.value);
  applyEditorSnapshot(previousSnapshot);
  lastKnownSnapshot = captureEditorSnapshot();
  nativeEditGroup = null;
  updatePreview();
  markDirty();
  return true;
}

function handleRedo() {
  if (redoStack.length === 0) return false;
  const currentSnapshot = captureEditorSnapshot();
  const nextSnapshot = redoStack.pop();
  pushHistory(undoStack, currentSnapshot, nextSnapshot.value);
  applyEditorSnapshot(nextSnapshot);
  lastKnownSnapshot = captureEditorSnapshot();
  nativeEditGroup = null;
  updatePreview();
  markDirty();
  return true;
}

function setCleanValue(value = editor.value) {
  cleanValue = value;
  state.dirty = false;
  updateTitle();
  scheduleQueuedFileOpenResume();
}

function setUnknownDirtyValue() {
  cleanValue = null;
  state.dirty = true;
  updateTitle();
}

async function clearRestoredSnapshotIfNeeded() {
  if (cleanValue !== null) return;
  await clearSnapshot();
}

function describeError(err) {
  if (err instanceof Error && typeof err.message === "string" && err.message.length > 0) {
    return err.message;
  }
  if (typeof err === "string" && err.length > 0) {
    return err;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

// --- Markdown Rendering ---
function applyHtmlToPreview({ html, segments }, syncSource = "active") {
  let patchMs = 0;
  if (html !== lastPreviewHtml) {
    const tmp = document.createElement("div");
    tmp.innerHTML = html;
    const patchStartedAt = performance.now();
    morphdom(preview, tmp, { childrenOnly: true });
    patchMs = performance.now() - patchStartedAt;
    lastPreviewHtml = html;
  }
  currentPreviewSegments = segments;
  scrollSync?.refreshPreviewMap();
  if (syncSource === "editor" && isEditorAutoSyncSuppressed()) {
    bindDeferredPreviewMeasurements("none");
    return patchMs;
  }
  if (syncSource === "editor") {
    scrollSync?.setActivePane("editor");
    scrollSync?.scheduleFromEditor("selection");
  } else if (syncSource === "preview") {
    scrollSync?.setActivePane("preview");
    scrollSync?.scheduleFromPreview();
  } else {
    scrollSync?.scheduleFromActivePane();
  }
  bindDeferredPreviewMeasurements(syncSource);
  return patchMs;
}

function cancelScheduledPreviewUpdate() {
  latestPreviewRequestId += 1;
  if (pendingPreviewFrame) {
    cancelAnimationFrame(pendingPreviewFrame);
    pendingPreviewFrame = 0;
  }
  pendingPreviewState = null;
  if (scheduledPreviewTimeout) {
    clearTimeout(scheduledPreviewTimeout);
    scheduledPreviewTimeout = 0;
  }
  if (scheduledPreviewIdle) {
    cancelIdleCallbackCompat(scheduledPreviewIdle);
    scheduledPreviewIdle = 0;
  }
  scheduledPreviewState = null;
}

function scheduleDeferredPreviewRefresh(syncSource = "editor", reason = "deferred", shouldRun = null) {
  cancelScheduledPreviewUpdate();
  const previewRequestId = ++latestPreviewRequestId;
  pendingPreviewState = { syncSource, shouldRun };
  pendingPreviewFrame = requestAnimationFrame(() => {
    pendingPreviewFrame = 0;
    const deferredState = pendingPreviewState;
    pendingPreviewState = null;
    if (previewRequestId !== latestPreviewRequestId) return;
    if (deferredState && typeof deferredState.shouldRun === "function" && !deferredState.shouldRun()) return;
    performPreviewUpdate(syncSource, reason);
  });
}

function performPreviewUpdate(syncSource = "editor", reason = "direct") {
  const markdown = editor.value;
  const currentPath = state.currentPath;
  const docProfile = getDocumentProfile(markdown);
  const renderStartedAt = performance.now();
  const rendered = renderPreviewWithMap(markdown, currentPath);
  const renderMs = performance.now() - renderStartedAt;
  updateTOC(markdown, 0);
  const patchMs = applyHtmlToPreview(rendered, syncSource);
  previewPerf.record({
    chars: markdown.length,
    profile: docProfile,
    reason,
    renderMs,
    patchMs,
    totalMs: renderMs + patchMs,
    sampledAt: Date.now(),
  });
}

function flushScheduledPreviewUpdate(syncSource = null) {
  if (pendingPreviewFrame && pendingPreviewState) {
    const deferredState = pendingPreviewState;
    const nextSyncSource = syncSource ?? deferredState.syncSource;
    cancelScheduledPreviewUpdate();
    if (typeof deferredState.shouldRun === "function" && !deferredState.shouldRun()) {
      return;
    }
    performPreviewUpdate(nextSyncSource, "flush");
    return;
  }
  if (!scheduledPreviewState) return;
  const nextSyncSource = syncSource ?? scheduledPreviewState.syncSource;
  cancelScheduledPreviewUpdate();
  performPreviewUpdate(nextSyncSource, "flush");
}

function schedulePreviewUpdate(reason = "input") {
  const markdown = editor.value;
  const docProfile = getDocumentProfile(markdown);
  const delayMs = getPreviewDelayMs(docProfile);
  const syncSource = getTypingPreviewSyncSource(docProfile);

  cancelScheduledPreviewUpdate();

  const run = () => {
    scheduledPreviewTimeout = 0;
    scheduledPreviewIdle = 0;
    scheduledPreviewState = null;
    performPreviewUpdate(syncSource, reason);
  };

  scheduledPreviewState = { syncSource, reason };
  if (delayMs <= 0) {
    run();
    return;
  }

  scheduledPreviewTimeout = window.setTimeout(() => {
    scheduledPreviewTimeout = 0;
    if (canUseIdleCallback) {
      scheduledPreviewIdle = window.requestIdleCallback(() => {
        run();
      }, { timeout: Math.max(180, delayMs + 120) });
      return;
    }
    run();
  }, delayMs);
}

function maybeResumeQueuedFileOpens() {
  if (!fileOpenListenerReady) return;
  if (state.dirty) return;
  if (fileOpenQueue.length === 0) return;
  if (fileOpenInFlight) return;
  if (activeFileSwitchCount > 0) return;
  void processQueuedFileOpens();
}

function scheduleQueuedFileOpenResume() {
  if (!fileOpenListenerReady || fileOpenQueue.length === 0) return;
  queueMicrotask(() => {
    maybeResumeQueuedFileOpens();
  });
}

export async function updatePreview(syncSource = "editor") {
  cancelScheduledPreviewUpdate();
  performPreviewUpdate(syncSource, "direct");
}

// --- Status ---
export function setStatus(text) {
  status.textContent = text;
}

function markDirty() {
  const wasDirty = state.dirty;
  state.dirty = cleanValue == null ? true : editor.value !== cleanValue;
  updateTitle();
  if (state.dirty) {
    scheduleSave(editor.value, state.currentPath);
  } else {
    cancelScheduledSave();
    if (wasDirty) {
      void clearSnapshot();
    }
  }
}

// --- Task List Checkbox Toggle ---
preview.addEventListener("click", (e) => {
  // Open external links in the system browser instead of navigating the WebView
  const anchor = e.target.closest("a[href]");
  if (anchor) {
    const href = anchor.getAttribute("href");
    if (href && (href.startsWith("http://") || href.startsWith("https://"))) {
      e.preventDefault();
      openUrl(href).catch(console.error);
      return;
    }
  }
  if (e.target.tagName === "INPUT" && e.target.type === "checkbox" && e.target.dataset.index != null) {
    const beforeSnapshot = captureEditorSnapshot();
    const cbIdx = parseInt(e.target.dataset.index);
    const text = editor.value;
    let count = 0;
    const newText = text.replace(/- \[([ xX])\]/g, (match, p1) => {
      if (count++ === cbIdx) {
        return p1.trim() === "" ? "- [x]" : "- [ ]";
      }
      return match;
    });
    editor.value = newText;
    commitProgrammaticEdit(beforeSnapshot);
  }
});

// --- Help Toggle ---
helpToggle.addEventListener("click", () => {
  const isVisible = helpPanel.style.display === "block";
  helpPanel.style.display = isVisible ? "none" : "block";
});

document.addEventListener("click", (e) => {
  if (!helpToggle.contains(e.target) && !helpPanel.contains(e.target)) {
    helpPanel.style.display = "none";
  }
  if (!btnExport.contains(e.target) && !exportDropdown.contains(e.target)) {
    exportDropdown.classList.remove("open");
  }
});

btnSettings?.addEventListener("click", openSettingsModal);
settingsClose?.addEventListener("click", closeSettingsModal);
settingsModal?.addEventListener("click", (e) => {
  if (e.target === settingsModal) closeSettingsModal();
});

settingsFontSize?.setAttribute("min", String(FONT_SIZE_RANGE.min));
settingsFontSize?.setAttribute("max", String(FONT_SIZE_RANGE.max));

settingsFontSize?.addEventListener("input", (e) => {
  applySettings({ fontSize: Number.parseInt(e.currentTarget.value, 10) });
});

settingsDisplayFont?.addEventListener("change", (e) => {
  applySettings({ displayFont: e.currentTarget.value });
});

settingsLanguage?.addEventListener("change", (e) => {
  applySettings({ uiLanguage: e.currentTarget.value });
});

settingsLineNumbers?.addEventListener("change", (e) => {
  applySettings({ showLineNumbers: e.currentTarget.checked });
});

settingsLineWrapping?.addEventListener("change", (e) => {
  applySettings({ lineWrapping: e.currentTarget.checked });
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && settingsModal?.classList.contains("open")) {
    closeSettingsModal();
  }
});

// --- Theme Switching ---
function applyTheme(theme) {
  document.body.dataset.theme = theme;
  themeToggle.textContent = theme === "dark" ? "\u2600" : "\u263D";
  localStorage.setItem("marka-theme", theme);
  requestAnimationFrame(() => {
    scrollSync?.invalidatePreviewMeasurements();
    scrollSync?.scheduleFromActivePane();
  });
}

themeToggle.addEventListener("click", () => {
  applyTheme(document.body.dataset.theme === "dark" ? "light" : "dark");
});

// --- Text Insertion Helpers ---
function insertText(text) {
  const beforeSnapshot = captureEditorSnapshot();
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  editor.value =
    editor.value.substring(0, start) + text + editor.value.substring(end);
  editor.selectionStart = editor.selectionEnd = start + text.length;
  commitProgrammaticEdit(beforeSnapshot);
}

function toggleFormat(prefix, suffix) {
  const beforeSnapshot = captureEditorSnapshot();
  if (!suffix) suffix = prefix;

  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const value = editor.value;

  const selectedText = value.substring(start, end);
  const before = value.substring(0, start);
  const after = value.substring(end);

  const newText = prefix + selectedText + suffix;
  editor.value = before + newText + after;

  if (start === end) {
    editor.selectionStart = editor.selectionEnd = start + prefix.length;
  } else {
    editor.selectionStart = start;
    editor.selectionEnd = start + newText.length;
  }

  commitProgrammaticEdit(beforeSnapshot);
}

// --- Shorthand Logic ---
function handleShortcutKey(e) {
  const start = editor.selectionStart;
  const value = editor.value;
  const textBefore = value.substring(0, start);

  // 1. Header Shortcut (#1 to #6)
  const headerMatch = textBefore.match(/[#＃]([1-6１-６])$/);
  if (headerMatch) {
    const beforeSnapshot = captureEditorSnapshot();
    e.preventDefault();
    let levelChar = headerMatch[1];
    if ("１２３４５６".includes(levelChar)) {
      const fullWidthDigits = "１２３４５６";
      levelChar = (fullWidthDigits.indexOf(levelChar) + 1).toString();
    }
    const level = parseInt(levelChar);
    const hashes = "#".repeat(level) + " ";
    const beforeMatch = value.substring(
      0,
      start - headerMatch[0].length,
    );
    const afterMatch = value.substring(start);
    editor.value = beforeMatch + hashes + afterMatch;
    editor.selectionStart = editor.selectionEnd =
      beforeMatch.length + hashes.length;
    commitProgrammaticEdit(beforeSnapshot);
    return true;
  }

  // 2. Table Shortcut (t1 to t9)
  const tableMatch = textBefore.match(/[tｔ]([1-9１-９])$/);
  if (tableMatch) {
    const beforeSnapshot = captureEditorSnapshot();
    e.preventDefault();
    let numChar = tableMatch[1];
    if ("１２３４５６７８９".includes(numChar)) {
      numChar = ("１２３４５６７８９".indexOf(numChar) + 1).toString();
    }
    const cols = parseInt(numChar);

    const headerRow =
      "| " + Array(cols).fill("Header").join(" | ") + " |\n";
    const separatorRow =
      "| " + Array(cols).fill("---").join(" | ") + " |\n";
    const bodyRow = "| " + Array(cols).fill(" ").join(" | ") + " |";
    const tableTemplate = headerRow + separatorRow + bodyRow;

    const beforeMatch = value.substring(
      0,
      start - tableMatch[0].length,
    );
    const afterMatch = value.substring(start);

    editor.value = beforeMatch + tableTemplate + afterMatch;
    const cursorOffset = headerRow.length + separatorRow.length + 2;
    editor.selectionStart = editor.selectionEnd =
      beforeMatch.length + cursorOffset;

    commitProgrammaticEdit(beforeSnapshot);
    return true;
  }

  // 3. Task List Shortcut ([] → - [ ] )
  const taskMatch = textBefore.match(/\[\]$/);
  if (taskMatch) {
    const beforeSnapshot = captureEditorSnapshot();
    e.preventDefault();
    const beforeMatch = value.substring(0, start - taskMatch[0].length);
    const afterMatch = value.substring(start);
    const taskMarker = "- [ ] ";
    editor.value = beforeMatch + taskMarker + afterMatch;
    editor.selectionStart = editor.selectionEnd =
      beforeMatch.length + taskMarker.length;
    commitProgrammaticEdit(beforeSnapshot);
    return true;
  }
  return false;
}

function addColumn(e) {
  const beforeSnapshot = captureEditorSnapshot();
  const start = editor.selectionStart;
  const value = editor.value;
  const lines = value.split("\n");

  let currentLineIdx = value.substring(0, start).split("\n").length - 1;
  let currentLine = lines[currentLineIdx];

  if (!currentLine.trim().startsWith("|")) return false;
  e.preventDefault();

  let startLine = currentLineIdx;
  while (startLine > 0 && lines[startLine - 1].trim().startsWith("|")) {
    startLine--;
  }
  let endLine = currentLineIdx;
  while (
    endLine < lines.length - 1 &&
    lines[endLine + 1].trim().startsWith("|")
  ) {
    endLine++;
  }

  const textBeforeCursorInLine = currentLine.substring(
    0,
    start - (value.lastIndexOf("\n", start - 1) + 1),
  );
  const colIdx = (textBeforeCursorInLine.match(/\|/g) || []).length;

  for (let i = startLine; i <= endLine; i++) {
    let rowParts = lines[i].split("|");
    let insertValue = "   ";
    if (lines[i].includes("---")) {
      insertValue = " --- ";
    }
    rowParts.splice(colIdx + 1, 0, insertValue);
    lines[i] = rowParts.join("|");
  }

  editor.value = lines.join("\n");
  commitProgrammaticEdit(beforeSnapshot);
  return true;
}

function autoFormatListSelection() {
  const beforeSnapshot = captureEditorSnapshot();
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const value = editor.value;

  const firstLineStart = value.lastIndexOf("\n", start - 1) + 1;
  const adjustedEnd = end > start && end > 0 && value[end - 1] === "\n" ? end - 1 : end;
  const lastLineEnd = value.indexOf("\n", adjustedEnd);
  const blockEnd = lastLineEnd === -1 ? value.length : lastLineEnd;
  const block = value.substring(firstLineStart, blockEnd);
  const lines = block.split("\n");

  const listRegex = /^(\s*)([-*](?:\s\[[ xX]\])?|\d+\.)\s(.*)$/;
  const hasListLine = lines.some((line) => listRegex.test(line));
  if (!hasListLine) return false;

  const orderedCounters = new Map();
  const newLines = lines.map((line) => {
    const match = line.match(listRegex);
    if (!match) {
      orderedCounters.clear();
      return line;
    }
    const indentLen = normalizeListIndentWidth(match[1]);
    const parsed = parseListLine(line);
    if (!parsed) return line;

    for (const key of Array.from(orderedCounters.keys())) {
      if (key > indentLen) orderedCounters.delete(key);
    }

    let marker;
    if (parsed.type === "ordered") {
      const current = orderedCounters.get(indentLen) || 0;
      const next = current + 1;
      orderedCounters.set(indentLen, next);
      marker = `${next}.`;
    } else if (parsed.type === "task") {
      orderedCounters.delete(indentLen);
      marker = `- [${parsed.checked ? "x" : " "}]`;
    } else {
      orderedCounters.delete(indentLen);
      marker = "-";
    }
    return `${" ".repeat(indentLen)}${marker} ${parsed.content}`;
  });

  const newBlock = newLines.join("\n");
  if (newBlock === block) return true;

  editor.value = value.substring(0, firstLineStart) + newBlock + value.substring(blockEnd);
  const lengthDelta = newBlock.length - block.length;
  editor.selectionStart = Math.max(firstLineStart, start);
  editor.selectionEnd = Math.max(firstLineStart, end + lengthDelta);
  commitProgrammaticEdit(beforeSnapshot);
  return true;
}

function toggleListTypeSelection() {
  const beforeSnapshot = captureEditorSnapshot();
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const value = editor.value;
  const { lines: allLines, offsets } = buildLineOffsets(value);
  const currentLineIndex = value.substring(0, start).split("\n").length - 1;

  let targetIndentLen = null;
  let rangeStart;
  let rangeEnd;
  if (start === end) {
    const parsedCurrent = parseListLine(allLines[currentLineIndex]);
    if (!parsedCurrent) return false;
    targetIndentLen = parsedCurrent.indentLen;

    rangeStart = currentLineIndex;
    while (rangeStart > 0) {
      const line = allLines[rangeStart - 1];
      if (line.trim().length === 0) break;
      const parsed = parseListLine(line);
      if (parsed && parsed.indentLen < targetIndentLen) break;
      rangeStart--;
    }
    rangeEnd = currentLineIndex;
    while (rangeEnd < allLines.length - 1) {
      const line = allLines[rangeEnd + 1];
      if (line.trim().length === 0) break;
      const parsed = parseListLine(line);
      if (parsed && parsed.indentLen < targetIndentLen) break;
      rangeEnd++;
    }
  } else {
    const firstLineStart = value.lastIndexOf("\n", start - 1) + 1;
    const adjustedEnd = end > start && end > 0 && value[end - 1] === "\n" ? end - 1 : end;
    const lastLineEnd = value.indexOf("\n", adjustedEnd);
    const blockEnd = lastLineEnd === -1 ? value.length : lastLineEnd;
    rangeStart = value.substring(0, firstLineStart).split("\n").length - 1;
    rangeEnd = value.substring(0, blockEnd).split("\n").length - 1;
    const rangeLines = allLines.slice(rangeStart, rangeEnd + 1);
    const parsedFirst = rangeLines.map((line) => parseListLine(line)).find((p) => p);
    if (!parsedFirst) return false;
    targetIndentLen = parsedFirst.indentLen;
  }

  const firstLineStart = offsets[rangeStart];
  const blockEnd = offsets[rangeEnd] + allLines[rangeEnd].length;
  const lines = allLines.slice(rangeStart, rangeEnd + 1);
  const block = value.substring(firstLineStart, blockEnd);
  const toggled = toggleListLinesAtIndent(lines, targetIndentLen);
  if (!toggled) return false;
  const newBlock = toggled.lines.join("\n");
  if (newBlock === block) return true;

  editor.value = value.substring(0, firstLineStart) + newBlock + value.substring(blockEnd);
  if (start === end) {
    const cursorPos = Math.max(firstLineStart, Math.min(start, editor.value.length));
    editor.selectionStart = editor.selectionEnd = cursorPos;
  } else {
    const lengthDelta = newBlock.length - block.length;
    const newStart = Math.max(firstLineStart, start);
    const newEnd = Math.max(firstLineStart, end + lengthDelta);
    editor.selectionStart = Math.min(newStart, newEnd);
    editor.selectionEnd = Math.max(newStart, newEnd);
  }
  commitProgrammaticEdit(beforeSnapshot);
  return true;
}

function buildLineOffsets(value) {
  const lines = value.split("\n");
  const offsets = [];
  let pos = 0;
  for (const line of lines) {
    offsets.push(pos);
    pos += line.length + 1;
  }
  return { lines, offsets };
}

function getCurrentTableContext(value, start) {
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const nextNewline = value.indexOf("\n", start);
  const lineEnd = nextNewline === -1 ? value.length : nextNewline;
  const line = value.substring(lineStart, lineEnd);
  if (!line.trim().startsWith("|")) return null;

  const cellRanges = getTableCellRanges(line);
  if (cellRanges.length === 0) return null;

  const { lines, offsets } = buildLineOffsets(value);
  const lineIndex = value.substring(0, lineStart).split("\n").length - 1;
  let blockStart = lineIndex;
  while (blockStart > 0 && lines[blockStart - 1].trim().startsWith("|")) {
    blockStart--;
  }
  let blockEnd = lineIndex;
  while (blockEnd < lines.length - 1 && lines[blockEnd + 1].trim().startsWith("|")) {
    blockEnd++;
  }

  const cursorInLine = start - lineStart;
  let cellIndex = cellRanges.length - 1;
  for (let i = 0; i < cellRanges.length; i++) {
    if (cursorInLine <= cellRanges[i].end) {
      cellIndex = i;
      break;
    }
  }

  return {
    line,
    lineStart,
    lineEnd,
    lineIndex,
    blockStart,
    blockEnd,
    lines,
    offsets,
    cellRanges,
    cellIndex,
  };
}

function placeCursorInCell(lineText, lineStart, cellRange) {
  const cellText = lineText.substring(cellRange.start, cellRange.end);
  const firstNonSpace = cellText.search(/\S/);
  const offset = firstNonSpace === -1 ? 0 : firstNonSpace;
  const pos = lineStart + cellRange.start + offset;
  editor.selectionStart = editor.selectionEnd = pos;
}

function handleTableTabNavigation(e) {
  const value = editor.value;
  const start = editor.selectionStart;
  const context = getCurrentTableContext(value, start);
  if (!context) return false;

  e.preventDefault();
  const tableRows = [];
  for (let i = context.blockStart; i <= context.blockEnd; i++) {
    tableRows.push(getTableCellRanges(context.lines[i]).length);
  }
  const target = resolveTableTabTarget(
    tableRows,
    context.lineIndex - context.blockStart,
    context.cellIndex,
    e.shiftKey,
  );
  if (!target) return true;
  const targetLineIndex = context.blockStart + target.rowIndex;
  let targetCellIndex = target.cellIndex;

  const targetLine = context.lines[targetLineIndex];
  const targetRanges = getTableCellRanges(targetLine);
  if (targetRanges.length === 0) return true;
  targetCellIndex = Math.max(0, Math.min(targetCellIndex, targetRanges.length - 1));
  placeCursorInCell(targetLine, context.offsets[targetLineIndex], targetRanges[targetCellIndex]);
  return true;
}

function handleTableCtrlEnter(e) {
  const value = editor.value;
  const start = editor.selectionStart;
  const context = getCurrentTableContext(value, start);
  if (!context) return false;

  e.preventDefault();
  const beforeSnapshot = captureEditorSnapshot();
  const colCount = context.cellRanges.length;
  if (colCount <= 0) return true;

  const newRow = `| ${Array(colCount).fill(" ").join(" | ")} |`;
  editor.value = value.substring(0, context.lineEnd) + `\n${newRow}` + value.substring(context.lineEnd);
  const insertedStart = context.lineEnd + 1;
  const firstCellRange = getTableCellRanges(newRow)[0];
  placeCursorInCell(newRow, insertedStart, firstCellRange);
  commitProgrammaticEdit(beforeSnapshot);
  return true;
}

function handleTableBackspaceDelete(e) {
  if (editor.selectionStart !== editor.selectionEnd) return false;
  const value = editor.value;
  const start = editor.selectionStart;
  const context = getCurrentTableContext(value, start);
  if (!context) return false;
  if (!isEmptyTableRow(context.line)) return false;

  e.preventDefault();
  const beforeSnapshot = captureEditorSnapshot();

  let newValue;
  let newPos;
  if (context.lineEnd < value.length) {
    newValue = value.substring(0, context.lineStart) + value.substring(context.lineEnd + 1);
    newPos = context.lineStart;
  } else if (context.lineStart > 0) {
    newValue = value.substring(0, context.lineStart - 1) + value.substring(context.lineEnd);
    newPos = context.lineStart - 1;
  } else {
    newValue = "";
    newPos = 0;
  }

  editor.value = newValue;
  editor.selectionStart = editor.selectionEnd = Math.max(0, Math.min(newPos, newValue.length));
  commitProgrammaticEdit(beforeSnapshot);
  return true;
}

function markerFromTemplate(source, template) {
  if (template.type === "ordered") return "1.";
  if (template.type === "task") {
    const checked = source.type === "task" && source.checked;
    return `${template.bulletChar} [${checked ? "x" : " "}]`;
  }
  return template.bulletChar;
}

function findTemplateAtIndent(fullLines, lineIndex, targetIndentLen, excludedStart, excludedEnd) {
  let blockStart = lineIndex;
  while (blockStart > 0 && fullLines[blockStart - 1].trim().length > 0) {
    blockStart--;
  }
  let blockEnd = lineIndex;
  while (
    blockEnd < fullLines.length - 1 &&
    fullLines[blockEnd + 1].trim().length > 0
  ) {
    blockEnd++;
  }

  for (let dist = 1; blockStart <= lineIndex - dist || lineIndex + dist <= blockEnd; dist++) {
    const up = lineIndex - dist;
    if (up >= blockStart && (up < excludedStart || up >= excludedEnd)) {
      const parsedUp = parseListLine(fullLines[up]);
      if (parsedUp && parsedUp.indentLen === targetIndentLen) return parsedUp;
    }
    const down = lineIndex + dist;
    if (down <= blockEnd && (down < excludedStart || down >= excludedEnd)) {
      const parsedDown = parseListLine(fullLines[down]);
      if (parsedDown && parsedDown.indentLen === targetIndentLen) return parsedDown;
    }
  }
  return null;
}

function handleListIndent(e) {
  const beforeSnapshot = captureEditorSnapshot();
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const value = editor.value;
  const fullLines = value.split("\n");

  // Get range of lines covered by selection
  let firstLineStart = value.lastIndexOf("\n", start - 1) + 1;
  let firstLineIndex = value.substring(0, firstLineStart).split("\n").length - 1;
  // When selection ends at a line boundary, exclude the next line
  const adjustedEnd = end > start && end > 0 && value[end - 1] === "\n" ? end - 1 : end;
  let lastLineEnd = value.indexOf("\n", adjustedEnd);
  let blockEnd = lastLineEnd === -1 ? value.length : lastLineEnd;

  const listRegex = /^(\s*)([-*](?:\s\[[ xX]\])?|\d+\.)\s/;

  // If cursor is on a <br> continuation line, expand upward to find the owning list marker
  if (!listRegex.test(value.substring(firstLineStart, blockEnd).split("\n")[0])) {
    const ctx = findListContext(value, start);
    if (!ctx) return false;
    // Walk upward to find the marker line
    for (let i = firstLineIndex - 1; i >= 0; i--) {
      if (listRegex.test(fullLines[i])) {
        firstLineIndex = i;
        firstLineStart = fullLines.slice(0, i).join("\n").length + (i > 0 ? 1 : 0);
        break;
      }
      if (!fullLines[i].trimEnd().endsWith("<br>")) break;
    }
  }

  // Calculate base indent (minimum indent of selected list items) before expanding downward
  const initialBlock = value.substring(firstLineStart, blockEnd);
  const baseIndent = initialBlock.split("\n").reduce((min, l) => {
    const p = parseListLine(l);
    return p && p.indentLen < min ? p.indentLen : min;
  }, Infinity);
  if (!isFinite(baseIndent)) return false; // no list lines in initial block

  // Expand downward to include child list items (indent > baseIndent) and <br> continuation lines
  let lastLineIndex = value.substring(0, blockEnd).split("\n").length - 1;
  for (let i = lastLineIndex + 1; i < fullLines.length; i++) {
    const fl = fullLines[i];
    if (!fl.trim()) break; // blank line stops
    const p = parseListLine(fl);
    if (p) {
      if (p.indentLen <= baseIndent) break; // sibling or parent level — stop
      lastLineIndex = i; // child item — include
    } else {
      // non-list line: include only if previous included line ended with <br>
      if (fullLines[i - 1].trimEnd().endsWith("<br>")) {
        lastLineIndex = i;
      } else {
        break;
      }
    }
  }
  // Recalculate blockEnd based on expanded lastLineIndex
  blockEnd = fullLines.slice(0, lastLineIndex + 1).join("\n").length;
  if (blockEnd > value.length) blockEnd = value.length;

  const block = value.substring(firstLineStart, blockEnd);
  const lines = block.split("\n");

  const hasListLine = lines.some((line) => listRegex.test(line));
  if (!hasListLine) return false;

  // Check if a list item at lineIndex (in fullLines) can be indented:
  // requires a sibling at the same indent level directly above (skipping continuation lines).
  function canIndentLine(lineIndex, currentIndentLen) {
    for (let i = lineIndex - 1; i >= 0; i--) {
      const l = fullLines[i];
      if (!l.trim()) break; // blank line stops search
      const p = parseListLine(l);
      if (p) {
        if (p.indentLen === currentIndentLen) return true;  // sibling found
        if (p.indentLen < currentIndentLen) return false;   // parent found — no sibling
        // p.indentLen > currentIndentLen: child/deeper item — skip and keep searching upward
      }
      // continuation line — keep searching upward
    }
    return false;
  }

  e.preventDefault();

  let newLines;
  let cursorDelta = 0;
  const orderedCounters = new Map();

  function resolveMarkerForTarget(parsed, template, targetIndentLen, lineIndex) {
    if (template && template.type !== "ordered") {
      return markerFromTemplate(parsed, template);
    }
    // If there is no template at the target indent, keep non-ordered markers as-is.
    // Ordered markers should still be renumbered for the new level.
    if (!template && parsed.type !== "ordered") {
      return parsed.marker;
    }
    const counterKey = `${targetIndentLen}`;
    const assigned = orderedCounters.get(counterKey);
    if (assigned != null) {
      const next = assigned + 1;
      orderedCounters.set(counterKey, next);
      return `${next}.`;
    }
    const previousNumber = findPreviousOrderedNumberAtIndent(
      fullLines,
      lineIndex,
      targetIndentLen,
      firstLineIndex,
      firstLineIndex + lines.length,
    );
    if (previousNumber != null) {
      const next = previousNumber + 1;
      orderedCounters.set(counterKey, next);
      return `${next}.`;
    }
    const seed = 1;
    orderedCounters.set(counterKey, seed);
    return `${seed}.`;
  }

  if (e.shiftKey) {
    // Outdent: remove up to 4 leading spaces from list lines and their <br> continuations
    let lastShift = 0;
    newLines = lines.map((line, i) => {
      if (listRegex.test(line)) {
        const parsed = parseListLine(line);
        if (!parsed) return line;
        const removed = line.match(/^( {1,4})/);
        if (removed) {
          const count = removed[1].length;
          lastShift = -count;
          if (i === 0) cursorDelta = lastShift;
          const targetIndentLen = parsed.indentLen - count;
          const template = findTemplateAtIndent(
            fullLines,
            firstLineIndex + i,
            targetIndentLen,
            firstLineIndex,
            firstLineIndex + lines.length,
          );
          const marker = resolveMarkerForTarget(parsed, template, targetIndentLen, firstLineIndex + i);
          return `${" ".repeat(targetIndentLen)}${marker} ${parsed.content}`;
        }
        lastShift = 0;
        return line;
      }
      // <br> continuation line: apply same shift as preceding list marker line
      if (lastShift < 0) {
        const stripped = line.substring(Math.min(-lastShift, line.search(/\S|$/)));
        return stripped;
      }
      return line;
    });
  } else {
    // Indent: add 4 spaces to list lines and their <br> continuations
    // Only allowed if a sibling at the same indent level exists directly above.
    let lastShift = 0;
    newLines = lines.map((line, i) => {
      if (listRegex.test(line)) {
        const parsed = parseListLine(line);
        if (!parsed) { lastShift = 0; return line; }
        if (parsed.indentLen <= baseIndent) {
          // Primary line: only indent if a sibling exists at the same level
          if (!canIndentLine(firstLineIndex + i, parsed.indentLen)) {
            lastShift = 0;
            return line;
          }
          lastShift = 4;
        } else {
          // Child line: only follow if the parent was actually indented
          if (lastShift === 0) return line;
          lastShift = 4;
        }
        if (i === 0) cursorDelta = lastShift;
        const targetIndentLen = parsed.indentLen + 4;
        const template = findTemplateAtIndent(
          fullLines,
          firstLineIndex + i,
          targetIndentLen,
          firstLineIndex,
          firstLineIndex + lines.length,
        );
        const marker = resolveMarkerForTarget(parsed, template, targetIndentLen, firstLineIndex + i);
        return `${" ".repeat(targetIndentLen)}${marker} ${parsed.content}`;
      }
      // <br> continuation line: apply same shift as preceding list marker line
      if (lastShift > 0) {
        return " ".repeat(lastShift) + line;
      }
      return line;
    });
  }

  const newBlock = newLines.join("\n");
  if (newBlock === block) return true;

  editor.value = value.substring(0, firstLineStart) + newBlock + value.substring(blockEnd);

  // Adjust cursor
  const newStart = Math.max(firstLineStart, start + cursorDelta);
  // If original had no selection (cursor only), keep it as cursor to avoid unexpected range selection
  const newEnd = start === end
    ? newStart
    : Math.max(firstLineStart, end + (newBlock.length - block.length));
  editor.setSelectionRange(newStart, newEnd);

  commitProgrammaticEdit(beforeSnapshot);
  return true;
}

function getShiftEnterContinuationIndent(value, cursorPos) {
  const lineStart = value.lastIndexOf("\n", cursorPos - 1) + 1;
  const currentLine = value.substring(lineStart, cursorPos);
  const listRegex = /^(\s*)([-*](?:\s\[[ xX]\])?|\d+\.)\s/;
  const lineMatch = currentLine.match(listRegex);
  if (lineMatch) {
    return " ".repeat(lineMatch[0].length);
  }
  const brListMatch = findListContext(value, cursorPos);
  if (brListMatch) {
    return " ".repeat(brListMatch[0].length);
  }
  return "";
}

function handleEnterKey(e) {
  const beforeSnapshot = captureEditorSnapshot();
  const start = editor.selectionStart;
  const value = editor.value;

  const previousNewline = value.lastIndexOf("\n", start - 1);
  const lineStart = previousNewline + 1;
  const nextNewline = value.indexOf("\n", start);
  const lineEnd = nextNewline === -1 ? value.length : nextNewline;
  const fullCurrentLine = value.substring(lineStart, lineEnd);
  const currentLine = value.substring(previousNewline + 1, start);

  // 1. Table Row Check
  if (fullCurrentLine.trim().startsWith("|")) {
    e.preventDefault();
    if (isEmptyTableRow(fullCurrentLine)) {
      let newValue;
      let newPos;
      if (lineEnd < value.length) {
        // Remove row plus trailing newline.
        newValue = value.substring(0, lineStart) + value.substring(lineEnd + 1);
        newPos = lineStart;
      } else if (lineStart > 0) {
        // Last row: remove preceding newline too.
        newValue = value.substring(0, lineStart - 1) + value.substring(lineEnd);
        newPos = lineStart - 1;
      } else {
        newValue = "";
        newPos = 0;
      }
      editor.value = newValue;
      editor.selectionStart = editor.selectionEnd = Math.max(0, Math.min(newPos, newValue.length));
      commitProgrammaticEdit(beforeSnapshot);
      return;
    }
    const pipeCount = (fullCurrentLine.match(/\|/g) || []).length;
    const colCount = pipeCount - 1;
    if (colCount > 0) {
      const newRow =
        "\n| " + Array(colCount).fill(" ").join(" | ") + " |";
      insertText(newRow);
      return;
    }
  }

  // 2. List Marker Check (includes task list: - [ ] / - [x])
  const listRegex = /^(\s*)([-*](?:\s\[[ xX]\])?|\d+\.)\s/;
  const match = currentLine.match(listRegex);

  if (match) {
    e.preventDefault();
    const fullMarker = match[0];
    const contentAfterMarker = currentLine
      .substring(fullMarker.length)
      .trim();

    if (contentAfterMarker.length === 0) {
      const lineStart = previousNewline + 1;
      const currentIndentLen = match[1].length;
      // If indented, try to outdent to parent list level
      if (currentIndentLen > 0) {
        const parentMatch = findParentListItem(value, start, currentIndentLen);
        if (parentMatch) {
          let nextMarker;
          if (parentMatch[2].match(/\d+\./)) {
            const parentNum = parseInt(parentMatch[2]);
            nextMarker = `${parentMatch[1]}${parentNum + 1}. `;
          } else {
            nextMarker = parentMatch[0].replace(/\[[xX]\]/, "[ ]");
          }
          editor.value = value.substring(0, lineStart) + nextMarker + value.substring(start);
          editor.selectionStart = editor.selectionEnd = lineStart + nextMarker.length;
          commitProgrammaticEdit(beforeSnapshot);
          return;
        }
      }
      editor.value =
        value.substring(0, lineStart) + value.substring(start);
      editor.selectionStart = editor.selectionEnd = lineStart;
      commitProgrammaticEdit(beforeSnapshot);
    } else {
      if (match[2].match(/\d+\./)) {
        const currentNum = parseInt(match[2]);
        const prefix = match[1];
        const nextMarker = `\n${prefix}${currentNum + 1}. `;
        insertText(nextMarker);
      } else {
        // Task list: always continue with unchecked checkbox
        const nextMarker = fullMarker.replace(/\[[xX]\]/, "[ ]");
        insertText("\n" + nextMarker);
      }
    }
  } else {
    // 3. Check if we're in a <br> continuation of a list
    const brListMatch = findListContext(value, start);
    if (brListMatch) {
      e.preventDefault();
      const contentOnLine = currentLine.trim();
      if (contentOnLine.length === 0) {
        // Empty continuation line — end the list with a paragraph break
        insertText("\n");
      } else {
        if (brListMatch[2].match(/\d+\./)) {
          const currentNum = parseInt(brListMatch[2]);
          const prefix = brListMatch[1];
          const nextMarker = `\n${prefix}${currentNum + 1}. `;
          insertText(nextMarker);
        } else {
          const nextMarker = brListMatch[0].replace(/\[[xX]\]/, "[ ]");
          insertText("\n" + nextMarker);
        }
      }
    } else {
      e.preventDefault();
      const hasNextLine = lineEnd < value.length;
      const nextLineStart = hasNextLine ? lineEnd + 1 : value.length;
      const nextLineBreak = hasNextLine ? value.indexOf("\n", nextLineStart) : -1;
      const nextLineEnd = nextLineBreak === -1 ? value.length : nextLineBreak;
      const nextLine = value.substring(nextLineStart, nextLineEnd);
      const isBlockSeparator =
        fullCurrentLine.trim().length === 0 &&
        nextLine.trim().length > 0;
      if (isBlockSeparator) {
        // Keep the cursor on a separator line while adding one blank line above/below it.
        editor.value = value.substring(0, start) + "\n\n" + value.substring(start);
        editor.selectionStart = editor.selectionEnd = start + 1;
        commitProgrammaticEdit(beforeSnapshot);
      } else {
        if (fullCurrentLine.trim().length === 0) {
          insertText("\n");
        } else {
          insertText("\n\n");
        }
      }
    }
  }
}

// --- Shared: confirm before discarding unsaved changes ---
// Returns true if safe to proceed (no unsaved changes, or user confirmed discard).
async function confirmDiscard(action = "new", options = {}) {
  if (!state.dirty) return true;
  const extraShouldRun = typeof options.shouldRun === "function"
    ? options.shouldRun
    : null;
  return await queueBlockingDialog(() => ask(t(`${action}.confirmMessage`), {
    title: t("new.confirmTitle"),
    kind: "warning",
    okLabel: t(`${action}.ok`),
    cancelLabel: t("new.cancel"),
  }), {
    flow: options.flow,
    shouldRun: () => state.dirty && (!extraShouldRun || extraShouldRun()),
    skippedValue: true,
    reserveContinuationOnResolve: (result) => result === true,
  });
}

// --- New File ---
async function handleNew() {
  if (!await confirmDiscard("new")) return;
  await stopWatching();
  editor.value = "";
  state.currentPath = null;
  state.lastSavedAt = null;
  await clearRestoredSnapshotIfNeeded();
  updatePreview();
  resetEditorHistory();
  setCleanValue("");
  setStatus(t("status.ready"));
}

// --- Print ---
function handlePrint() {
  exportDropdown.classList.remove("open");
  flushScheduledPreviewUpdate("editor");
  window.print();
}

// --- File Operations ---
function updateTitle() {
  const filename = state.currentPath
    ? state.currentPath.split(/[\\/]/).pop()
    : t("title.untitled");
  const dirtyMark = state.dirty ? " *" : "";
  document.title = `${filename}${dirtyMark} - ${t("title.suffix")}`;
}

async function handleOpen() {
  try {
    const flowId = ++latestInteractiveOpenFlowId;
    await runDialogFlow(async (flow) => {
      if (!await confirmDiscard("open", { flow })) return;
      const selectedPath = await pickOpenPath({ flow });
      if (!selectedPath) return;
      if (!shouldRunInteractiveOpenFlow({
        flowId,
        latestInteractiveOpenFlowId,
        activeFileSwitchCount,
        queuedFileOpenCount: fileOpenQueue.length,
      })) {
        return;
      }
      await openFileFromPath(selectedPath);
    }, {
      shouldRun: () => shouldRunInteractiveOpenFlow({
        flowId,
        latestInteractiveOpenFlowId,
        activeFileSwitchCount,
        queuedFileOpenCount: fileOpenQueue.length,
      }),
    });
  } catch (err) {
    console.error("Open failed:", err);
    setStatus(t("status.fsError", describeError(err)));
  }
}

async function handleSave() {
  if (!state.currentPath) {
    return handleSaveAs();
  }
  try {
    flushScheduledPreviewUpdate("editor");
    suppressNextChange();
    await actionSave(state.currentPath, editor.value);
    state.lastSavedAt = Date.now();
    await clearSnapshot();
    setCleanValue(editor.value);
    setStatus(t("status.saved", state.currentPath.split(/[\\/]/).pop()));
  } catch (err) {
    console.error("Save failed:", err);
    clearSuppression();
    setStatus(t("status.saveFailed"));
  }
}

async function handleSaveAs() {
  let suppressedSamePathSave = false;
  try {
    flushScheduledPreviewUpdate("editor");
    const previousPath = state.currentPath;
    const path = await actionPickSaveAsPath(previousPath, editor.value);
    if (!path) return;
    const wasWatchingSamePath = previousPath === path;
    if (wasWatchingSamePath) {
      suppressNextChange();
      suppressedSamePathSave = true;
    }
    await actionSave(path, editor.value);
    state.currentPath = path;
    state.lastSavedAt = Date.now();
    await clearSnapshot();
    if (!wasWatchingSamePath) {
      await startWatching(path);
    }
    setCleanValue(editor.value);
    setStatus(t("status.saved", path.split(/[\\/]/).pop()));
  } catch (err) {
    console.error("Save As failed:", err);
    if (suppressedSamePathSave) {
      clearSuppression();
    }
    setStatus(t("status.saveAsFailed"));
  }
}

// --- Button Handlers ---
btnNew.addEventListener("click", handleNew);
btnOpen.addEventListener("click", handleOpen);
btnSave.addEventListener("click", handleSave);
btnSaveAs.addEventListener("click", handleSaveAs);
btnSearch?.addEventListener("click", () => {
  editor.openSearch();
  editor.focus();
});

// --- Export Dropdown ---
btnExport.addEventListener("click", (e) => {
  e.stopPropagation();
  exportDropdown.classList.toggle("open");
  if (exportDropdown.classList.contains("open")) {
    void loadExportModule();
    void loadExportModalModule();
  }
});

async function handleExportDocx() {
  exportDropdown.classList.remove("open");
  try {
    const { exportDocx } = await loadExportModule();
    const path = await exportDocx(editor.value, state.currentPath);
    if (path) setStatus(t("status.exported", path.split(/[\\/]/).pop()));
  } catch (err) {
    console.error("Export DOCX failed:", err);
    setStatus(t("status.exportFailed"));
  }
}

async function handleExportTxt() {
  exportDropdown.classList.remove("open");
  try {
    const { exportTxt } = await loadExportModule();
    const path = await exportTxt(editor.value, state.currentPath);
    if (path) setStatus(t("status.exported", path.split(/[\\/]/).pop()));
  } catch (err) {
    console.error("Export TXT failed:", err);
    setStatus(t("status.exportFailed"));
  }
}

exportDocxBtn.addEventListener("click", handleExportDocx);
exportTxtBtn.addEventListener("click", handleExportTxt);

async function handleExportPdf() {
  exportDropdown.classList.remove("open");
  try {
    flushScheduledPreviewUpdate("editor");
    const { openExportModal } = await loadExportModalModule();
    const path = await openExportModal(editor.value, state.currentPath);
    if (path) setStatus(t("status.exported", path.split(/[\\/]/).pop()));
  } catch (err) {
    console.error("Export PDF failed:", err);
    setStatus(t("status.exportFailed"));
  }
}

async function handleExportHtml() {
  exportDropdown.classList.remove("open");
  try {
    const { exportHtml } = await loadExportModule();
    const path = await exportHtml(editor.value, state.currentPath);
    if (path) setStatus(t("status.exported", path.split(/[\\/]/).pop()));
  } catch (err) {
    console.error("Export HTML failed:", err);
    setStatus(t("status.exportFailed"));
  }
}

exportPdfBtn.addEventListener("click", handleExportPdf);
exportHtmlBtn.addEventListener("click", handleExportHtml);
exportPrintBtn.addEventListener("click", handlePrint);

// --- Keyboard Event Handler ---
editor.addEventListener("keydown", (e) => {
  scrollSync?.setActivePane("editor");
  if (e.ctrlKey || e.metaKey) {
    const key = e.key.toLowerCase();
    if (key === "enter") {
      if (handleTableCtrlEnter(e)) return;
    }
    if (key === "z") {
      e.preventDefault();
      if (e.shiftKey) {
        handleRedo();
      } else {
        handleUndo();
      }
      return;
    } else if (key === "y") {
      e.preventDefault();
      handleRedo();
      return;
    } else if (e.shiftKey && (e.code === "Digit7" || key === "7")) {
      e.preventDefault();
      if (toggleListTypeSelection()) return;
    } else if (key === "l" && e.shiftKey) {
      e.preventDefault();
      if (autoFormatListSelection()) return;
    }
    if (key === "o") {
      e.preventDefault();
      handleOpen();
      return;
    } else if (key === "s") {
      e.preventDefault();
      if (e.shiftKey) {
        handleSaveAs();
      } else {
        handleSave();
      }
      return;
    } else if (key === "b") {
      e.preventDefault();
      toggleFormat("**");
      return;
    } else if (key === "i") {
      e.preventDefault();
      toggleFormat("*");
      return;
    } else if (key === "u") {
      e.preventDefault();
      toggleFormat("<u>", "</u>");
      return;
    } else if (e.key === "." || e.key === ">") {
      if (addColumn(e)) return;
    }
  }

  if (e.key === "Tab") {
    if (handleTableTabNavigation(e)) return;
    if (handleListIndent(e)) return;
    if (!e.shiftKey && handleShortcutKey(e)) return;
  }
  if (e.key === "Backspace") {
    if (handleTableBackspaceDelete(e)) return;
  }
  if (e.key === " ") {
    if (handleShortcutKey(e)) return;
  }

  if (e.key === "Enter") {
    suppressEditorAutoSync();
    if (e.shiftKey) {
      e.preventDefault();
      const continuationIndent = getShiftEnterContinuationIndent(editor.value, editor.selectionStart);
      insertText("<br>\n" + continuationIndent);
    } else {
      handleEnterKey(e);
    }
  }
});

// --- User Input ---
editor.addEventListener("beforeinput", (e) => {
  scrollSync?.setActivePane("editor");
  const inputType = typeof e?.inputType === "string" ? e.inputType : "unknown";
  setPendingInputType(inputType);
  if (inputType !== "historyUndo" && inputType !== "historyRedo") return;
  if (!e.cancelable) return;
  e.preventDefault();
  if (inputType === "historyUndo") {
    handleUndo();
  } else {
    handleRedo();
  }
  pendingInputType = "unknown";
});

editor.addEventListener("paste", () => {
  scrollSync?.setActivePane("editor");
  setPendingInputType("insertFromPaste");
});

// --- Scroll Sync ---
const divider = document.getElementById("divider");
const previewWrapper = document.getElementById("preview-wrapper");
const container = document.querySelector(".container");
const workspaceSplit = document.querySelector(".workspace-split");
const SPLIT_RATIO_KEY = "marka-split-ratio";

function clampSplitRatio(value) {
  return Math.max(0.1, Math.min(0.9, value));
}

function loadSplitRatio() {
  const stored = Number.parseFloat(localStorage.getItem(SPLIT_RATIO_KEY) ?? "");
  if (!Number.isFinite(stored)) return 0.5;
  return clampSplitRatio(stored);
}

let splitRatio = loadSplitRatio();

function applySplitRatio(nextRatio = splitRatio) {
  if (!workspaceSplit) return;

  splitRatio = clampSplitRatio(nextRatio);
  const totalWidth = workspaceSplit.clientWidth - divider.offsetWidth;
  if (totalWidth <= 0) return;

  editorPane.style.flex = "none";
  previewWrapper.style.flex = "none";
  editorPane.style.width = `${splitRatio * totalWidth}px`;
  previewWrapper.style.width = `${(1 - splitRatio) * totalWidth}px`;
}

scrollSync = createScrollSync({
  editor,
  preview,
  getSegments: () => currentPreviewSegments,
});

let deferredMeasureFrame = 0;
function scheduleDeferredSync(syncSource = "active") {
  if (!scrollSync) return;
  if (syncSource === "none") return;
  scrollSync.invalidatePreviewMeasurements();
  if (syncSource === "editor" && isEditorAutoSyncSuppressed()) return;
  if (syncSource === "editor") {
    scrollSync.setActivePane("editor");
    scrollSync.scheduleFromEditor("scroll");
    return;
  }
  if (syncSource === "preview") {
    scrollSync.setActivePane("preview");
    scrollSync.scheduleFromPreview();
    return;
  }
  scrollSync.scheduleFromActivePane();
}

function bindDeferredPreviewMeasurements(syncSource = "active") {
  preview.querySelectorAll("img").forEach((img) => {
    if (!img.complete) {
      img.addEventListener("load", () => scheduleDeferredSync(syncSource), { once: true });
      img.addEventListener("error", () => scheduleDeferredSync(syncSource), { once: true });
    }
  });
  if (deferredMeasureFrame) cancelAnimationFrame(deferredMeasureFrame);
  deferredMeasureFrame = requestAnimationFrame(() => {
    deferredMeasureFrame = 0;
    scheduleDeferredSync(syncSource);
  });
}

editor.addEventListener("pointerdown", () => {
  scrollSync.setActivePane("editor");
});
editor.addEventListener("wheel", () => {
  scrollSync.setActivePane("editor");
});
editor.addEventListener("focus", () => {
  scrollSync.setActivePane("editor");
});
editor.addEventListener("blur", () => {
  flushScheduledPreviewUpdate("editor");
});
preview.addEventListener("pointerdown", () => {
  scrollSync.setActivePane("preview");
});
preview.addEventListener("wheel", () => {
  scrollSync.setActivePane("preview");
});

editor.addEventListener("scroll", () => {
  if (scrollSync.shouldIgnorePaneScroll("editor")) return;
  scrollSync.scheduleFromEditor("scroll");
});

preview.addEventListener("scroll", () => {
  if (scrollSync.shouldIgnorePaneScroll("preview")) return;
  scrollSync.scheduleFromPreview();
});

const layoutObserver = new ResizeObserver(() => {
  applySplitRatio();
  scheduleDeferredSync();
});
layoutObserver.observe(editorHost);
layoutObserver.observe(previewWrapper);
layoutObserver.observe(container);
window.addEventListener("resize", () => {
  applySplitRatio();
  scheduleDeferredSync();
});
document.addEventListener("preview-style-change", scheduleDeferredSync);
requestAnimationFrame(() => applySplitRatio());

// --- Draggable Divider ---
divider.addEventListener("mousedown", (e) => {
  e.preventDefault();
  divider.classList.add("dragging");
  const onMouseMove = (e) => {
    if (!workspaceSplit) return;
    const rect = workspaceSplit.getBoundingClientRect();
    const total = rect.width - divider.offsetWidth;
    if (total <= 0) return;
    const offset = e.clientX - rect.left - divider.offsetWidth / 2;
    applySplitRatio(offset / total);
    scheduleDeferredSync();
  };
  const onMouseUp = () => {
    divider.classList.remove("dragging");
    document.removeEventListener("mousemove", onMouseMove);
    document.removeEventListener("mouseup", onMouseUp);
    localStorage.setItem(SPLIT_RATIO_KEY, String(splitRatio));
    scheduleDeferredSync();
  };
document.addEventListener("mousemove", onMouseMove);
  document.addEventListener("mouseup", onMouseUp);
});

// --- Expose for file-ops module ---
export function getEditorValue() {
  return editor.value;
}

export function setEditorValue(text) {
  editor.value = text;
  updatePreview();
  resetEditorHistory();
}

// --- Open file from path (file association / single-instance) ---
async function openFileFromPath(filePath) {
  const requestId = ++latestFileOpenRequestId;
  const previousPath = state.currentPath;
  latestExternalChangeRequestId += 1;
  pendingExternalChangePath = null;
  activeFileSwitchCount += 1;
  try {
    await stopWatching();
    const text = await readDocumentText(filePath);
    if (requestId !== latestFileOpenRequestId) return false;
    const shouldClearRestoredSnapshot = cleanValue === null;
    editor.value = text;
    state.currentPath = filePath;
    state.lastSavedAt = Date.now();
    resetEditorHistory();
    setCleanValue(text);
    scheduleDeferredPreviewRefresh("editor", "open", () => (
      requestId === latestFileOpenRequestId &&
      state.currentPath === filePath
    ));
    if (shouldClearRestoredSnapshot) {
      await clearSnapshot();
    }
    setStatus(t("status.opened", filePath.split(/[\\/]/).pop()));
    addToRecentFiles(filePath);
    await startWatching(filePath);
    return true;
  } catch (err) {
    if (requestId !== latestFileOpenRequestId) return false;
    console.error("Failed to open file from path:", err);
    if (previousPath && state.currentPath === previousPath) {
      await startWatching(previousPath);
    }
    setStatus(t("status.fsError", describeError(err)));
    return false;
  } finally {
    activeFileSwitchCount = Math.max(0, activeFileSwitchCount - 1);
    maybeResumeQueuedFileOpens();
  }
}

async function processQueuedFileOpens() {
  if (fileOpenInFlight) return fileOpenInFlight;

  fileOpenInFlight = (async () => {
    while (fileOpenListenerReady && fileOpenQueue.length > 0) {
      const nextPath = fileOpenQueue.shift();
      if (!nextPath) continue;
      if (!await confirmDiscard("open")) {
        fileOpenQueue.length = 0;
        return;
      }
      await openFileFromPath(nextPath);
    }
  })();

  try {
    await fileOpenInFlight;
  } finally {
    fileOpenInFlight = null;
  }
}

// --- Startup: restore snapshot if available ---
async function init() {
  applySettings(appSettings, { persist: false });
  applyTranslations();
  updateEditorFooter();
  renderHelp();
  loadSavedStyle();
  initPreviewStylePanel();

  // Initialize sidebar with deps for file opening
  initSidebar({
    getEditor: () => editor,
    getState: () => state,
    openFile: async (filePath) => {
      if (!await confirmDiscard("open")) return;
      await openFileFromPath(filePath);
    },
    setStatus: (msg) => setStatus(msg),
    onFileDeleted: async () => {
      await clearRestoredSnapshotIfNeeded();
      await stopWatching();
      editor.value = "";
      state.currentPath = null;
      resetEditorHistory();
      setCleanValue("");
      updatePreview();
      updateTitle();
      setStatus(t("status.ready"));
    },
    onFileRenamed: async (oldPath, newPath) => {
      if (state.currentPath !== oldPath) return;
      await stopWatching();
      state.currentPath = newPath;
      updateTitle();
      await startWatching(newPath);
    },
  });

  const savedTheme = localStorage.getItem("marka-theme") || "light";
  applyTheme(savedTheme);

  // External file change handler
  async function drainExternalChanges() {
    if (externalChangeInFlight) return;
    externalChangeInFlight = true;
    try {
      while (pendingExternalChangePath) {
        const filePath = pendingExternalChangePath;
        const requestId = latestExternalChangeRequestId;
        pendingExternalChangePath = null;

        if (activeFileSwitchCount > 0) continue;
        if (filePath !== state.currentPath) continue;

        try {
          const text = await readTextFile(filePath);
          if (requestId !== latestExternalChangeRequestId) continue;
          if (activeFileSwitchCount > 0) continue;
          if (filePath !== state.currentPath) continue;

          if (!state.dirty) {
            editor.value = text;
            updatePreview();
            resetEditorHistory();
            setCleanValue(text);
            setStatus(t("status.reloaded"));
            continue;
          }

          activeExternalConflictPath = filePath;
          let reload = false;
          try {
            reload = await queueBlockingDialog(() => ask(t("conflict.message"), {
              title: t("conflict.title"),
              kind: "warning",
              okLabel: t("conflict.reload"),
              cancelLabel: t("conflict.keep"),
            }), {
              shouldRun: () => shouldShowExternalConflictPrompt({
                requestId,
                latestExternalChangeRequestId,
                activeFileSwitchCount,
                filePath,
                currentPath: state.currentPath,
                dirty: state.dirty,
              }),
              skippedValue: false,
            });
          } finally {
            activeExternalConflictPath = null;
          }

          if (requestId !== latestExternalChangeRequestId) continue;
          if (activeFileSwitchCount > 0) continue;
          if (filePath !== state.currentPath) continue;
          if (!reload) continue;

          editor.value = text;
          updatePreview();
          resetEditorHistory();
          setCleanValue(text);
          await clearSnapshot();
          setStatus(t("status.reloaded"));
        } catch (err) {
          if (requestId !== latestExternalChangeRequestId) continue;
          console.error("External change reload failed:", err);
        }
      }
    } finally {
      externalChangeInFlight = false;
      if (pendingExternalChangePath) {
        void drainExternalChanges();
      }
    }
  }

  setExternalChangeHandler((filePath) => {
    latestExternalChangeRequestId += 1;
    pendingExternalChangePath = filePath;
    if (activeExternalConflictPath === filePath) return;
    void drainExternalChanges();
  });

  await listen("file-open", async (event) => {
    latestInteractiveOpenFlowId += 1;
    fileOpenQueue.push(event.payload);
    if (!fileOpenListenerReady) return;
    await processQueuedFileOpens();
  });

  await drainPendingFileQueueFromBackend();
  await invoke("mark_ready").catch((err) => {
    console.error("mark_ready failed:", err);
  });
  await drainPendingFileQueueFromBackend();

  if (fileOpenQueue.length > 0) {
    fileOpenListenerReady = true;
    await processQueuedFileOpens();
    void loadInstalledFonts();
    return;
  }
  try {
    const restored = await checkRestore({
      shouldRun: () => shouldShowRestorePrompt({
        queuedFileOpenCount: fileOpenQueue.length,
      }),
    });
    if (restored) {
      editor.value = restored.text;
      state.currentPath = restored.currentPath;
      resetEditorHistory();
      setUnknownDirtyValue();
      scheduleDeferredPreviewRefresh("editor", "restore", () => cleanValue === null);
      setStatus(t("status.restored"));
      if (restored.currentPath) await startWatching(restored.currentPath);
      fileOpenListenerReady = true;
      await drainPendingFileQueueFromBackend();
      await processQueuedFileOpens();
      void loadInstalledFonts();
      return;
    }
  } catch (err) {
    console.error("Restore failed:", err);
  }
  updatePreview();
  resetEditorHistory();
  setCleanValue(editor.value);
  fileOpenListenerReady = true;
  await drainPendingFileQueueFromBackend();
  await processQueuedFileOpens();
  void loadInstalledFonts();
}

init();
