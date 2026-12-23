import * as vscode from 'vscode';

export type DelayedProgressOptions = {
  title: string;
  cancellable?: boolean;
  delayMs?: number;
  location?: vscode.ProgressLocation;
  signal?: AbortSignal;
  onCancel?: () => void;
};

export const DEFAULT_PROGRESS_DELAY_MS = 350;

function createToken(): {
  token: vscode.CancellationToken;
  cancel: () => void;
  dispose: () => void;
} {
  let cancelled = false;
  const listeners = new Set<() => void>();
  const token: vscode.CancellationToken = {
    get isCancellationRequested() {
      return cancelled;
    },
    onCancellationRequested(listener: (e: unknown) => unknown, thisArgs?: unknown) {
      if (cancelled) {
        listener.call(thisArgs, undefined);
        return {dispose() {}};
      }
      const fn = () => {
        listener.call(thisArgs, undefined);
      };
      listeners.add(fn);
      return {
        dispose() {
          listeners.delete(fn);
        }
      };
    }
  };
  return {
    token,
    cancel() {
      if (cancelled) return;
      cancelled = true;
      for (const fn of [...listeners]) fn();
      listeners.clear();
    },
    dispose() {
      listeners.clear();
    }
  };
}

/**
 * Runs an async task and only displays a VS Code progress notification if it
 * takes longer than `delayMs`. Fast operations complete with zero notification
 * flicker while slow ones smoothly surface a cancellable progress toast.
 */
export async function withDelayedProgress<T>(
  options: DelayedProgressOptions,
  task: (progress: vscode.Progress<{message?: string; increment?: number}>, token: vscode.CancellationToken) => Promise<T>
): Promise<T> {
  const delayMs = options.delayMs ?? DEFAULT_PROGRESS_DELAY_MS;
  const {token, cancel, dispose} = createToken();
  let finished = false;
  let activeProgress: vscode.Progress<{message?: string; increment?: number}> | undefined;
  let latestReport: {message?: string; increment?: number} | undefined;
  let pendingIncrement = 0;

  const abortListener = () => cancel();
  if (options.signal) {
    if (options.signal.aborted) cancel();
    else options.signal.addEventListener('abort', abortListener, {once: true});
  }

  const progressProxy: vscode.Progress<{message?: string; increment?: number}> = {
    report(value) {
      if (finished) return;
      if (activeProgress) {
        activeProgress.report(value);
      } else {
        if (typeof value.increment === 'number') pendingIncrement += value.increment;
        latestReport = value.message !== undefined
          ? {message: value.message, increment: pendingIncrement || undefined}
          : {message: latestReport?.message, increment: pendingIncrement || undefined};
      }
    }
  };

  let resolveUi: (() => void) | undefined;
  let uiShown = false;

  if (delayMs <= 0) {
    try {
      return await vscode.window.withProgress({
        location: options.location ?? vscode.ProgressLocation.Notification,
        title: options.title,
        cancellable: options.cancellable
      }, (progress, uiToken) => {
        const sub = uiToken.onCancellationRequested?.(() => {
          cancel();
          options.onCancel?.();
        });
        return task(progress, token).finally(() => sub?.dispose());
      });
    } finally {
      finished = true;
      options.signal?.removeEventListener('abort', abortListener);
      dispose();
    }
  }

  const timer = setTimeout(() => {
    if (finished || token.isCancellationRequested) return;
    uiShown = true;
    void vscode.window.withProgress({
      location: options.location ?? vscode.ProgressLocation.Notification,
      title: options.title,
      cancellable: options.cancellable
    }, (progress, uiToken) => {
      if (finished) return Promise.resolve();
      activeProgress = progress;
      if (latestReport) {
        progress.report(latestReport);
        latestReport = undefined;
        pendingIncrement = 0;
      }
      const sub = uiToken.onCancellationRequested?.(() => {
        cancel();
        options.onCancel?.();
      });
      if (uiToken.isCancellationRequested) {
        cancel();
        options.onCancel?.();
      }
      return new Promise<void>(resolve => {
        if (finished) {
          sub?.dispose();
          resolve();
          return;
        }
        resolveUi = () => {
          sub?.dispose();
          resolve();
        };
      });
    });
  }, delayMs);

  try {
    return await task(progressProxy, token);
  } finally {
    finished = true;
    clearTimeout(timer);
    if (uiShown) {
      activeProgress = undefined;
      resolveUi?.();
    }
    options.signal?.removeEventListener('abort', abortListener);
    dispose();
  }
}
