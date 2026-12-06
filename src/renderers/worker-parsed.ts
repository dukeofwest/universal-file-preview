/**
 * The mark one of this library's own renderers carries to say that the parser worker may parse for
 * it. Internal module, and a module of its own on purpose.
 *
 * The renderers in the default registry are named in `registry.ts` already, so `instanceof` costs
 * nothing there. The PDF renderers are deliberately *not* in the default registry, and naming
 * `PdfRenderer` in `registry.ts` would put the whole PDF reader into every bundle that imports
 * `FilePreviewer`, whether or not the application previews PDFs. A symbol this package does not
 * export keeps the test out of that module: only a class inside this package can set it, so a
 * renderer an application registers still parses and renders through `render()`, on the main
 * thread, exactly as before.
 */
export const PARSES_IN_WORKER: unique symbol = Symbol("ufp.parsesInWorker");

/** A renderer of this package's own whose format the parser worker handles. */
export interface WorkerParsedRenderer {
  readonly [PARSES_IN_WORKER]: true;
}

export const parsesInWorker = (renderer: object): boolean =>
  (renderer as Partial<WorkerParsedRenderer>)[PARSES_IN_WORKER] === true;
