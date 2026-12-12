import { pathToFileURL } from 'node:url';
import type * as vscode from 'vscode';

/** VS Code's runtime is only available inside the extension host. */
export class Disposable implements vscode.Disposable {
  constructor(private cleanup: (() => void) | undefined) {}

  static from(...items: vscode.Disposable[]): Disposable {
    return new Disposable(() => {
      for (const item of items) item.dispose();
    });
  }

  dispose(): void {
    const cleanup = this.cleanup;
    this.cleanup = undefined;
    cleanup?.();
  }
}

export class FileUri implements vscode.Uri {
  readonly scheme = 'file';
  readonly authority = '';
  readonly query = '';
  readonly fragment = '';

  constructor(readonly fsPath: string) {}

  get path(): string {
    return this.fsPath;
  }

  toString(): string {
    return pathToFileURL(this.fsPath).toString();
  }

  toJSON() {
    return { scheme: this.scheme, path: this.path };
  }

  with(): never {
    throw new Error('Unexpected URI modification');
  }
}
