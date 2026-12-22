const TARGET_SIZE = 128;

// Comments are matched first so an "<svg" inside one is skipped. Quoted values
// are matched whole so a ">" inside one doesn't end the tag early.
const COMMENT_OR_SVG_TAG = /<!--[\s\S]*?-->|<svg(?=[\s/>])(?:"[^"]*"|'[^']*'|[^>"'])*>/g;
// The lookbehind only lets a match start at the start of a name, which keeps the
// scan linear on malformed tags.
const ATTRIBUTE = /(?<![^\s"'])([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function getAttr(tag: string, name: string): string | null {
  for (const [, attrName, doubleQuoted, singleQuoted] of tag.matchAll(ATTRIBUTE)) {
    if (attrName === name) return doubleQuoted ?? singleQuoted;
  }
  return null;
}

/** Overwrites the attribute where it is, or adds it right after `<svg`. */
function setAttr(tag: string, name: string, value: string): string {
  const attr = `${name}="${value}"`;
  if (getAttr(tag, name) === null) return `<svg ${attr}${tag.slice("<svg".length)}`;
  return tag.replace(ATTRIBUTE, (match, attrName) => (attrName === name ? attr : match));
}

/**
 * Sizes the SVG to 128×128. Only the root `<svg>` tag is read or changed:
 * width, height and stroke-width on child elements are part of the artwork.
 */
export function normalizeSvg(svgContent: string): string {
  const svg = svgContent.trim();

  const root = [...svg.matchAll(COMMENT_OR_SVG_TAG)].find((m) => m[0].startsWith("<svg"));
  if (!root) return svg;

  let tag = root[0];

  // If no viewBox exists, try to create one from width/height
  if (getAttr(tag, "viewBox") === null) {
    const w = parseFloat(getAttr(tag, "width") ?? "");
    const h = parseFloat(getAttr(tag, "height") ?? "");
    if (!isNaN(w) && !isNaN(h)) {
      tag = setAttr(tag, "viewBox", `0 0 ${w} ${h}`);
    }
  }

  tag = setAttr(tag, "width", String(TARGET_SIZE));
  tag = setAttr(tag, "height", String(TARGET_SIZE));

  // Ensure xmlns is present
  if (getAttr(tag, "xmlns") === null) {
    tag = setAttr(tag, "xmlns", "http://www.w3.org/2000/svg");
  }

  return svg.slice(0, root.index) + tag + svg.slice(root.index + root[0].length);
}
