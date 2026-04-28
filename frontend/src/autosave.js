import {
  readTextFile,
  writeTextFile,
  exists,
  mkdir,
} from "@tauri-apps/plugin-fs";
import { appDataDir, join } from "@tauri-apps/api/path";
import { ask } from "@tauri-apps/plugin-dialog";
import { t } from "./i18n.js";
import { queueBlockingDialog } from "./dialog-queue.js";

const AUTOSAVE_DIR = "autosave";
const AUTOSAVE_FILE = "snapshot.md~";
const AUTOSAVE_META = "snapshot.json";
const DEBOUNCE_MS = 500;

let debounceTimer = null;
let basePath = null;

async function getBasePath() {
  if (basePath) return basePath;
  basePath = await appDataDir();
  return basePath;
}

async function ensureDir() {
  const base = await getBasePath();
  const dir = await join(base, AUTOSAVE_DIR);
  if (!(await exists(dir))) {
    await mkdir(dir, { recursive: true });
  }
  return dir;
}

export async function saveSnapshot(text, currentPath) {
  try {
    const dir = await ensureDir();
    await writeTextFile(await join(dir, AUTOSAVE_FILE), text);
    await writeTextFile(
      await join(dir, AUTOSAVE_META),
      JSON.stringify({
        currentPath: currentPath || null,
        savedAt: Date.now(),
      }),
    );
  } catch (err) {
    console.error("Autosave failed:", err);
  }
}

export function cancelScheduledSave() {
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
}

export function scheduleSave(text, currentPath) {
  cancelScheduledSave();
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    saveSnapshot(text, currentPath);
  }, DEBOUNCE_MS);
}

export async function clearSnapshot() {
  try {
    const dir = await ensureDir();
    await writeTextFile(await join(dir, AUTOSAVE_FILE), "");
    await writeTextFile(await join(dir, AUTOSAVE_META), "{}");
  } catch {
    // ignore
  }
}

export async function checkRestore(options = {}) {
  try {
    const dir = await ensureDir();
    const snapshotPath = await join(dir, AUTOSAVE_FILE);
    const metaPath = await join(dir, AUTOSAVE_META);

    if (!(await exists(snapshotPath))) return null;

    const text = await readTextFile(snapshotPath);
    if (!text || text.trim().length === 0) return null;

    let meta = {};
    try {
      if (await exists(metaPath)) {
        meta = JSON.parse(await readTextFile(metaPath));
      }
    } catch {
      // ignore meta parse errors
    }

    const shouldRun = typeof options.shouldRun === "function"
      ? options.shouldRun
      : null;

    const confirmed = await queueBlockingDialog(() => ask(
      t("restore.message"),
      {
        title: t("restore.title"),
        kind: "warning",
        okLabel: t("restore.ok"),
        cancelLabel: t("restore.cancel"),
      },
    ), {
      shouldRun: () => !shouldRun || shouldRun(),
      skippedValue: null,
    });

    if (confirmed === true) {
      if (shouldRun && !shouldRun()) {
        return null;
      }
      return { text, currentPath: meta.currentPath || null };
    }
    if (confirmed === false) {
      await clearSnapshot();
    }
    return null;
  } catch (err) {
    console.error("Restore check failed:", err);
    return null;
  }
}
