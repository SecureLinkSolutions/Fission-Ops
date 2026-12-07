// Pure-JS PDF text extraction — no native deps. `unpdf` ships its own
// serverless build of PDF.js with the Node/edge polyfills already applied,
// and only needs a native canvas (@napi-rs/canvas) for its optional
// page-to-image rendering helper, which this never calls. This deliberately
// avoids `pdf-parse`, which pulls in `@napi-rs/canvas` as a hard dependency;
// that binary has been observed to crash with SIGILL ("invalid opcode") on
// hosts whose CPU lacks the instruction set it was built against.

// unpdf ships ESM-only with no CJS build, and this project's tsconfig uses
// classic (node10) module resolution, which can't follow its "exports" map
// for a static import. Dynamic import() sidesteps both issues.
export async function extractPdfText(buffer: Buffer): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { text } = await extractText(pdf, { mergePages: true });
  return text;
}
