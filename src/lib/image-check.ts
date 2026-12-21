import sharp from "sharp";
import { ImageFetchError } from "./image-fetch-error";

// A favicon URL can answer 200 with a web page instead of an image: a
// marketing site that redirects every unknown path to a landing page, a
// soft 404, a login wall. On Dec 20 connect.trimble.com sent
// /favicons/favicon.svg to the Trimble Connect product page, the page had an
// inline <svg> icon in it, so it passed the old "contains <svg and </svg>"
// test and a 1.5 MB HTML page was merged as trimble_connect.svg (same for
// jade_note_mcp on Dec 14). Everything that becomes a logo now goes through
// the checks below.

const HTML_CONTENT_TYPE = /^\s*(?:text\/html|application\/xhtml\+xml)/i;
const HTML_MARKERS = /<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]/i;
// Most logos are a few KB; the largest real one on logo-cdn master (Dec 21)
// is about 600 KB. The HTML pages that got through were 1.5 MB.
export const MAX_SVG_BYTES = 1024 * 1024;

/** True when a response or its first bytes look like a web page. */
export function looksLikeHtml(text: string, contentType?: string | null): boolean {
  if (contentType && HTML_CONTENT_TYPE.test(contentType)) return true;
  return HTML_MARKERS.test(text.slice(0, 4096));
}

// Leading junk allowed before the <svg> root: BOM, XML declaration, comments,
// an SVG doctype, whitespace.
const PROLOG = /^(?:\uFEFF|\s+|<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\s+svg[^>]*>)*/i;

/**
 * Returns why `text` isn't a standalone SVG document, or null when it is.
 * The root element must be <svg> and the document must end with </svg>; a
 * page that merely contains an <svg> somewhere is rejected.
 */
export function svgDocumentProblem(text: string): string | null {
  if (looksLikeHtml(text)) return "it's an HTML page, not an SVG file";
  const body = text.replace(PROLOG, "");
  if (!/^<svg[\s>]/i.test(body)) return "it doesn't start with an <svg> element";
  if (!/<\/svg>\s*(?:<!--[\s\S]*?-->\s*)*$/i.test(body)) return "it doesn't end with </svg>";
  if (/<script[\s>]/i.test(body)) return "it contains a <script>";
  if (/<foreignObject[\s>]/i.test(body)) return "it contains a <foreignObject>";
  return null;
}

function hasImageSignature(b: Buffer): boolean {
  const starts = (...bytes: number[]) => bytes.every((v, i) => b[i] === v);
  return (
    starts(0x89, 0x50, 0x4e, 0x47) || // PNG
    starts(0xff, 0xd8, 0xff) || // JPEG
    starts(0x47, 0x49, 0x46, 0x38) || // GIF
    starts(0x00, 0x00, 0x01, 0x00) || // ICO
    (starts(0x52, 0x49, 0x46, 0x46) && b.subarray(8, 12).toString("latin1") === "WEBP") ||
    b.subarray(4, 8).toString("latin1") === "ftyp" // AVIF/HEIC
  );
}

/**
 * Reads a fetched candidate and throws ImageFetchError (so the next candidate
 * is tried) when the server answered with a web page instead of an image.
 */
export function assertNotHtml(buffer: Buffer, contentType: string | null, url: string): void {
  // Bytes win over the header: a real PNG served as text/html is still a PNG.
  if (hasImageSignature(buffer)) return;
  const head = buffer.subarray(0, 4096).toString("utf8");
  if (looksLikeHtml(head, contentType)) {
    throw new ImageFetchError(
      `Not an image: ${url} returned a web page (${contentType || "no content-type"})`
    );
  }
}

/**
 * Last check before a logo is committed: the SVG must be a standalone SVG
 * document of a sane size that actually renders. Throws a plain Error, which
 * fails the run with a comment on the issue and opens no PR.
 */
export async function assertCommittableSvg(svg: string, slug: string): Promise<void> {
  const problem = svgDocumentProblem(svg);
  if (problem) {
    const hint = looksLikeHtml(svg) || problem.includes("start with")
      ? " The site probably answered the favicon request with a web page."
      : "";
    throw new Error(
      `The ${slug} logo isn't a valid SVG (${problem}), so nothing was committed.${hint} Comment a replacement SVG or image here.`
    );
  }
  const bytes = Buffer.byteLength(svg);
  if (bytes > MAX_SVG_BYTES) {
    throw new Error(
      `The ${slug} logo came out ${Math.round(bytes / 1024)} KB, too big to be a real logo (limit ${MAX_SVG_BYTES / 1024} KB). Nothing was committed. Comment a replacement SVG or image here.`
    );
  }
  try {
    const { width, height } = await sharp(Buffer.from(svg)).metadata();
    if (!width || !height) throw new Error("no size");
    await sharp(Buffer.from(svg)).resize(64, 64).png().toBuffer();
  } catch (err) {
    throw new Error(
      `The ${slug} logo doesn't render as an SVG (${err instanceof Error ? err.message : String(err)}), so nothing was committed. Comment a replacement SVG or image here.`
    );
  }
}
