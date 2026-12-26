import { getDocument } from "pdfjs-dist";

// The decoders of JPEG 2000 and JBIG2, common in scans: without them pdf.js leaves those images blank.
const wasmUrl = new URL("pdfjs/", document.baseURI).pathname;

export const readPdf = (data: Uint8Array, password?: string) => getDocument({ data, password, wasmUrl }).promise;
