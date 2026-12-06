import type { FileFormat } from "../detection/detect-format.js";
import { PreviewError } from "../errors.js";
import { createPdfUrl, revokePdfUrl } from "./image-url.js";
import { parsePdf, type PdfParseOptions } from "../parsers/pdf/pdf.js";
import type { FileRenderer, RendererContext, RendererInstance } from "./types.js";
import { renderNotice } from "./xlsx-renderer.js";
import { noticeEntries } from "./workbook-layout.js";

/**
 * Renderer that hands a PDF to the browser's own PDF viewer, in an iframe over a `blob:` URL.
 *
 * **This is the one renderer in this library that does not do the rendering.** The browser parses and
 * draws the document; this library only decides whether to hand it over, bounds the bytes and cleans
 * up afterwards. The security boundary is therefore the browser's PDF implementation, not this code,
 * and no claim is made about it. In return the result is a real, full-fidelity PDF preview with no
 * third-party engine.
 *
 * It is **not** in the default registry, for three reasons an application has to weigh:
 *
 * 1. **It needs a Content Security Policy that allows it.** The policy this project recommends
 *    (docs/security.md) sets `object-src 'none'` and no `frame-src`, so `frame-src` falls back to
 *    `default-src 'self'` and a `blob:` URL does not satisfy it. An embedder must add `frame-src
 *    blob:`, which is a deliberate widening of that policy.
 * 2. **Rendering is not universal.** Browsers with a built-in viewer show the document; environments
 *    without one (notably Electron-based webviews, which is what VS Code uses) may show an empty
 *    frame or offer a download instead. Which is which must be demonstrated per environment, not
 *    assumed, before a product advertises PDF preview.
 * 3. **The viewer is the browser's, so zoom and fit cannot be driven from here**; the controls are
 *    the ones the browser's viewer draws inside the frame.
 *
 * Where those are not acceptable, `PdfRenderer` shows the document's structure and text instead, with
 * no CSP change and no reliance on the environment.
 */
export interface PdfEmbedOptions extends PdfParseOptions {
  /**
   * The iframe's `sandbox` attribute, or `null` for no attribute at all, which is the default.
   *
   * There is no sandbox by default because a sandboxed frame cannot show a PDF in Chrome: its
   * built-in viewer needs script and plugin access inside the frame, and a `sandbox` attribute
   * without them makes Chrome replace the frame with "This page has been blocked by Chrome"
   * (verified in Chrome; the same is reported for Edge). Granting `allow-scripts allow-same-origin`
   * instead would be no sandbox at all, since a frame holding both can remove its own attribute.
   *
   * What the absence of a sandbox does and does not mean: the frame holds the browser's own PDF
   * viewer, not page script, so a document cannot reach this page's DOM through it. What a document
   * can do is whatever that viewer allows, which this library neither controls nor inspects — the
   * same boundary the class comment describes. Set a value here if an environment you support does
   * render under a sandbox and you want one.
   */
  readonly sandbox?: string | null;
  /** Height of the frame, as a CSS length. Default "100%". */
  readonly height?: string;
}

export class PdfEmbedRenderer implements FileRenderer {
  readonly formats: readonly FileFormat[] = ["pdf"];

  constructor(private readonly options: PdfEmbedOptions = {}) {}

  async render(context: RendererContext): Promise<RendererInstance> {
    // The document is read first, as a gate rather than for display: an encrypted file is refused
    // here instead of making the browser's viewer ask a reader for a password, and what the document
    // would like the viewer to do — scripts, launch actions, embedded files, external links — is
    // reported. Text extraction is switched off, because none of it is shown.
    const notices = await this.#gate(context);

    // Through the same funnel as every other blob URL this library makes (image-url.ts), because the
    // reason that funnel exists — a blob URL carries the page's origin — applies to PDF too.
    const url = createPdfUrl(context.bytes);

    const root = document.createElement("div");
    root.className = "ufp-pdf-embed";
    if (notices.length) root.append(renderNotice(notices));
    const frame = document.createElement("iframe");
    frame.className = "ufp-pdf-frame";
    frame.title = context.file.name;
    frame.setAttribute("referrerpolicy", "no-referrer");
    // No attribute unless one was asked for: see PdfEmbedOptions.sandbox for why a sandboxed frame
    // cannot show a PDF in Chrome.
    const sandbox = this.options.sandbox ?? null;
    if (sandbox !== null) frame.setAttribute("sandbox", sandbox);
    frame.style.height = this.options.height ?? "100%";
    frame.src = url;
    root.append(frame);

    let revoked = false;
    const revoke = () => { if (!revoked) { revoked = true; revokePdfUrl(url); } };
    // A load that is cancelled while the frame is being created must not leak the URL.
    if (context.signal.aborted) { revoke(); throw new PreviewError("Preview loading was cancelled.", "aborted"); }
    context.signal.addEventListener("abort", revoke, { once: true });

    return {
      element: root,
      // Zoom belongs to the browser's viewer inside the frame; there is nothing to drive from here.
      destroy() {
        frame.removeAttribute("src");
        revoke();
        root.replaceChildren();
      },
    };
  }

  /** Reads the document for refusal and reporting only; returns the notice entries to show. */
  async #gate(context: RendererContext): Promise<ReturnType<typeof noticeEntries>> {
    const limits = { ...this.options.limits, maxTextLength: 1 };
    try {
      const model = await parsePdf(context.bytes, context.file.name, { signal: context.signal, limits });
      // "This preview shows text, not layout" is untrue here: the browser draws the real page.
      return noticeEntries(model.diagnostics).filter(entry => entry.code !== "pdf.text-only");
    } catch (error) {
      if (error instanceof PreviewError && (error.code === "unsupported-feature" || error.code === "aborted")) throw error;
      // The browser's viewer is more tolerant of damaged files than this reader, so a file this
      // reader cannot make sense of is still handed over rather than refused.
      if (error instanceof PreviewError) return [];
      throw error;
    }
  }
}
