/**
 * The part of the Visual Studio Code extension API this extension uses, declared here rather than
 * taken from `@types/vscode`.
 *
 * The project's rule is zero dependencies, development ones included unless they earn their place,
 * and the surface used here is small and has been stable for years. The cost is real and worth
 * stating: these declarations are this project's description of someone else's API, so a mistake
 * in them is a compile-time lie rather than a compile-time error. They are therefore deliberately
 * narrow — only what is called, with only the members that are called — so that anything outside
 * this file fails to compile instead of being quietly mistyped. The API they describe is documented
 * at https://code.visualstudio.com/api/references/vscode-api.
 *
 * Declarations are `readonly` wherever the real API is, and optional members are omitted rather
 * than guessed at.
 */
declare module "vscode" {
  /** A disposable resource, which the extension's own subscriptions list owns. */
  export interface Disposable {
    dispose(): unknown;
  }

  /** A resource identifier. Only the members this extension reads are declared. */
  export interface Uri {
    readonly scheme: string;
    readonly path: string;
    readonly fsPath: string;
    toString(skipEncoding?: boolean): string;
  }

  export namespace Uri {
    /** Joins path segments onto a URI, as the API's own `Uri.joinPath` does. */
    export function joinPath(base: Uri, ...pathSegments: string[]): Uri;
    export function file(path: string): Uri;
  }

  /** What an activating extension is given; `subscriptions` is disposed when it deactivates. */
  export interface ExtensionContext {
    readonly subscriptions: Disposable[];
    readonly extensionUri: Uri;
  }

  /** Cancellation, as the API hands it to a provider. */
  export interface CancellationToken {
    readonly isCancellationRequested: boolean;
    onCancellationRequested(listener: () => unknown): Disposable;
  }

  export interface WebviewOptions {
    readonly enableScripts?: boolean;
    /** The only directories the webview may load local resources from. */
    readonly localResourceRoots?: readonly Uri[];
  }

  export interface Webview {
    html: string;
    options: WebviewOptions;
    /** The source to name in a Content Security Policy for this webview's own resources. */
    readonly cspSource: string;
    /** Rewrites a file URI into one the webview may load. */
    asWebviewUri(localResource: Uri): Uri;
    onDidReceiveMessage(listener: (message: unknown) => unknown): Disposable;
    postMessage(message: unknown): Thenable<boolean>;
  }

  export interface WebviewPanel {
    readonly webview: Webview;
    onDidDispose(listener: () => unknown): Disposable;
  }

  /** A document a custom editor opens. This extension's documents are read-only and hold no state. */
  export interface CustomDocument {
    readonly uri: Uri;
    dispose(): void;
  }

  export interface CustomReadonlyEditorProvider<T extends CustomDocument = CustomDocument> {
    openCustomDocument(uri: Uri, openContext: unknown, token: CancellationToken): T | Thenable<T>;
    resolveCustomEditor(document: T, webviewPanel: WebviewPanel, token: CancellationToken): void | Thenable<void>;
  }

  export namespace window {
    export function registerCustomEditorProvider(
      viewType: string,
      provider: CustomReadonlyEditorProvider<never> | CustomReadonlyEditorProvider<CustomDocument>,
      options?: { readonly webviewOptions?: { readonly retainContextWhenHidden?: boolean }; readonly supportsMultipleEditorsPerDocument?: boolean },
    ): Disposable;
    export function showErrorMessage(message: string): Thenable<string | undefined>;
    export const tabGroups: TabGroups;
  }

  export namespace commands {
    export function registerCommand(command: string, callback: (...args: never[]) => unknown): Disposable;
    export function executeCommand<T = unknown>(command: string, ...args: unknown[]): Thenable<T>;
  }

  export interface FileStat {
    readonly size: number;
  }

  /** Watches one file or a glob below a folder. */
  export interface FileSystemWatcher extends Disposable {
    onDidChange(listener: (uri: Uri) => unknown): Disposable;
    onDidCreate(listener: (uri: Uri) => unknown): Disposable;
    onDidDelete(listener: (uri: Uri) => unknown): Disposable;
  }

  /** A glob relative to a folder, which is how a single file is watched without escaping it. */
  export class RelativePattern {
    constructor(base: Uri, pattern: string);
  }

  /** One editor tab. Only the input's URI is read, and only when it has one. */
  export interface Tab {
    readonly input: unknown;
  }
  export interface TabGroup {
    readonly activeTab: Tab | undefined;
  }
  export interface TabGroups {
    readonly activeTabGroup: TabGroup;
  }

  export interface Configuration {
    get<T>(section: string, defaultValue: T): T;
  }

  export namespace workspace {
    export function getConfiguration(section?: string): Configuration;
    export function createFileSystemWatcher(pattern: RelativePattern): FileSystemWatcher;
    export const fs: {
      readFile(uri: Uri): Thenable<Uint8Array>;
      stat(uri: Uri): Thenable<FileStat>;
    };
  }
}

/** The API returns `Thenable`, which is `PromiseLike` by another name. */
interface Thenable<T> extends PromiseLike<T> {}

/**
 * The two globals this extension uses that are neither the editor's API nor part of ES2022.
 *
 * Declared here rather than by adding `@types/node` or the DOM library: the point of this file is
 * that the extension compiles against a stated surface and takes no typings dependency, and both
 * of these are present in the extension host and in a webview alike, under the same names.
 */
declare const crypto: {
  getRandomValues<T extends Uint8Array>(array: T): T;
};
declare function setTimeout(handler: () => void, timeout: number): unknown;
