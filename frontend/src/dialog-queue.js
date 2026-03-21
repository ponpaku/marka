let dialogQueue = Promise.resolve();

export function queueDialog(task) {
  const run = dialogQueue.catch(() => {}).then(task);
  dialogQueue = run.catch(() => {});
  return run;
}
