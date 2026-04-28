export function shouldRunInteractiveOpenFlow({
  flowId,
  latestInteractiveOpenFlowId,
  activeFileSwitchCount,
  queuedFileOpenCount,
}) {
  return (
    flowId === latestInteractiveOpenFlowId &&
    activeFileSwitchCount === 0 &&
    queuedFileOpenCount === 0
  );
}

export function shouldShowRestorePrompt({ queuedFileOpenCount }) {
  return queuedFileOpenCount === 0;
}

export function shouldShowExternalConflictPrompt({
  requestId,
  latestExternalChangeRequestId,
  activeFileSwitchCount,
  filePath,
  currentPath,
  dirty,
}) {
  return (
    requestId === latestExternalChangeRequestId &&
    activeFileSwitchCount === 0 &&
    filePath === currentPath &&
    dirty === true
  );
}
