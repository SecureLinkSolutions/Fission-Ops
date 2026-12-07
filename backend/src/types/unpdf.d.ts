// Minimal ambient declaration for `unpdf`. The real package is ESM-only with
// an "exports" map that this project's classic (node10) module resolution
// can't follow — see pdfTextExtraction.ts, which loads it via dynamic
// import(). This just gives that dynamic import its types back, scoped to
// the two functions actually used here; it mirrors node_modules/unpdf/dist/index.d.mts.
declare module 'unpdf' {
  export interface PDFDocumentProxy {
    numPages: number;
  }

  export function getDocumentProxy(source: Uint8Array): Promise<PDFDocumentProxy>;

  export function extractText(
    source: PDFDocumentProxy,
    options: { mergePages: true },
  ): Promise<{ totalPages: number; text: string }>;
}
