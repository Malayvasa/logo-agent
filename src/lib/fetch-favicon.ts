interface FaviconResult {
  candidates: string[];
}

export async function fetchFavicon(
  websiteUrl: string
): Promise<FaviconResult> {
  const url = new URL(websiteUrl);
  const origin = url.origin;
  const domain = url.hostname;

  const candidates: string[] = [];

  // Strategy 1: Parse HTML for icons
  console.log(`[fetch-favicon] Fetching HTML from ${origin}`);
  let htmlIcons: { href: string; size: number }[] = [];
  // Where the site actually landed. connect.trimble.com redirects to
  // www.trimble.com/en/products/trimble-connect, and that page's relative icon
  // links (/favicons/favicon.svg) only exist on www.trimble.com.
  let finalOrigin = origin;
  try {
    const page = await findIconsFromHtml(origin);
    htmlIcons = page.icons;
    finalOrigin = page.finalOrigin;
  } catch (err) {
    console.log(`[fetch-favicon] HTML parsing failed: ${err}`);
  }

  // Add large HTML icons first (known size >= 64px)
  const largeHtmlIcons = htmlIcons.filter((i) => i.size >= 64);
  for (const icon of largeHtmlIcons) {
    console.log(`[fetch-favicon] HTML icon candidate: ${icon.href} (${icon.size}px)`);
    candidates.push(icon.href);
  }

  // Strategy 2: Try common icon paths (often higher quality)
  const commonPaths = [
    "/favicon-192x192.png",
    "/favicon-96x96.png",
    "/favicon.png",
    "/apple-touch-icon.png",
    "/apple-touch-icon-precomposed.png",
  ];

  // Try the site we landed on first; the original host can answer every path
  // with a redirect to a web page, which the image/* check below skips.
  const origins = finalOrigin === origin ? [origin] : [finalOrigin, origin];
  for (const base of origins) {
    for (const path of commonPaths) {
      try {
        const testUrl = `${base}${path}`;
        const res = await fetch(testUrl, { method: "HEAD", redirect: "follow" });
        if (res.ok) {
          const contentType = res.headers.get("content-type") || "";
          if (contentType.startsWith("image/")) {
            if (!candidates.includes(testUrl)) {
              console.log(`[fetch-favicon] Common path candidate: ${testUrl}`);
              candidates.push(testUrl);
            }
          }
        }
      } catch {
        // continue to next path
      }
    }
  }

  // Strategy 3: Add remaining HTML icons (unknown/small size)
  const smallHtmlIcons = htmlIcons.filter((i) => i.size < 64);
  for (const icon of smallHtmlIcons) {
    if (!candidates.includes(icon.href)) {
      console.log(`[fetch-favicon] HTML icon candidate (small/unknown): ${icon.href}`);
      candidates.push(icon.href);
    }
  }

  // Strategy 4: Google's favicon API (always works, variable quality)
  const googleUrl = `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;
  console.log(`[fetch-favicon] Adding Google API fallback: ${googleUrl}`);
  candidates.push(googleUrl);

  console.log(`[fetch-favicon] Total candidates: ${candidates.length}`);
  return { candidates };
}

async function findIconsFromHtml(
  origin: string
): Promise<{ icons: { href: string; size: number }[]; finalOrigin: string }> {
  const res = await fetch(origin, {
    redirect: "follow",
    headers: { "User-Agent": "Mozilla/5.0 (compatible; LogoAgent/1.0)" },
  });

  // Relative hrefs resolve against the page they came from, i.e. the URL we
  // ended up on after redirects, not the one we asked for.
  const pageUrl = res.url || origin;
  let finalOrigin = origin;
  try {
    finalOrigin = new URL(pageUrl).origin;
  } catch {
    // keep the original origin
  }
  if (finalOrigin !== origin) {
    console.log(`[fetch-favicon] ${origin} redirected to ${pageUrl}`);
  }

  if (!res.ok) return { icons: [], finalOrigin };

  const html = await res.text();

  // Find all <link> tags with rel containing "icon"
  const linkRegex =
    /<link\s+[^>]*rel=["'](?:[^"']*(?:icon|apple-touch-icon)[^"']*)["'][^>]*>/gi;
  const links = html.match(linkRegex) || [];

  interface IconCandidate {
    href: string;
    size: number;
    isAppleTouch: boolean;
  }

  const candidates: IconCandidate[] = [];

  for (const link of links) {
    const hrefMatch = link.match(/href=["']([^"']+)["']/);
    if (!hrefMatch) continue;

    const href = hrefMatch[1];
    const isAppleTouch = /apple-touch-icon/i.test(link);

    // Parse sizes attribute (e.g. sizes="180x180")
    const sizesMatch = link.match(/sizes=["'](\d+)x(\d+)["']/);
    const size = sizesMatch ? parseInt(sizesMatch[1], 10) : isAppleTouch ? 180 : 0;

    // Resolve relative URLs
    let fullUrl: string;
    try {
      fullUrl = new URL(href, pageUrl).href;
    } catch {
      continue;
    }

    // Skip .ico files — they're usually tiny and multi-res containers
    if (fullUrl.endsWith(".ico")) continue;

    candidates.push({ href: fullUrl, size, isAppleTouch });
  }

  if (candidates.length === 0) return { icons: [], finalOrigin };

  // Sort: largest first, prefer regular favicon over apple-touch
  candidates.sort((a, b) => {
    if (b.size !== a.size) return b.size - a.size;
    if (!a.isAppleTouch && b.isAppleTouch) return -1;
    if (a.isAppleTouch && !b.isAppleTouch) return 1;
    return 0;
  });

  console.log(
    `[fetch-favicon] Found ${candidates.length} icon candidates from HTML`
  );

  return {
    icons: candidates.map((c) => ({ href: c.href, size: c.size })),
    finalOrigin,
  };
}
