# Project Optimizations & Engineering Notes (Interview Preparation Guide)

This document explains the real-world bottlenecks encountered in the **TaskManager** full-stack project, why they happened, how they were solved without sacrificing quality or functionality, and how to present them clearly in technical interviews.

---

## 1. Document HTML Export Size Optimization (100% Lossless)

### The Problem
The Document Editor supports rich block types: `text`, `heading`, `image`, `table`, `drawing`, `audio`, `video`, `code`, `quote`, `checklist`, `callout`, and `divider`.

When a user exported a rich document containing media (images, drawings, audio, video) using the **HTML** button, the generated `.html` file became **extremely large**, even though the text, tables, and CSS were tiny (only a few kilobytes).

### Root Cause Analysis
Inspecting the frontend pipeline revealed three reasons for the bloat:

1. **Inline Base64 Data URIs everywhere**
   - [ImageBlock.tsx](client/src/components/editor/ImageBlock.tsx), [MediaBlock.tsx](client/src/components/editor/MediaBlock.tsx), and [DrawingBlock.tsx](client/src/components/editor/DrawingBlock.tsx) convert uploaded media and HTML5 `<canvas>` drawings into `data:<mime>;base64,...` strings (`FileReader.readAsDataURL` and `canvas.toDataURL('image/png')`).
   - [htmlExporter.ts](client/src/services/htmlExporter.ts) embedded every Base64 string directly inside `<img src="...">`, `<audio src="...">`, and `<video><source src="..."></video>`.
   - **Base64 encoding inflates binary size by ~33%** (4 ASCII characters for every 3 binary bytes). For example, 30 MB of raw video/audio/images becomes ~40 MB inside a single HTML file.
2. **Duplicate Media Duplication**
   - If the same image, drawing, audio, or video appeared multiple times in a document, the entire multi-megabyte Base64 string was repeated for every occurrence.
3. **Unstripped Image Metadata & Unminified Output**
   - Uploaded JPEGs and PNGs often carry large non-pixel metadata (EXIF data, XMP, embedded camera thumbnails, IPTC, PNG text/EXIF chunks), and the generated HTML/CSS contained unnecessary formatting whitespace.

### Important Engineering Constraint (Information Theory)
A key point to mention in interviews:
- Video (`MP4`/`WebM`), audio (`MP3`/`AAC`/`OGG`), and `JPEG` files are **already compressed** formats.
- No lossless algorithm (such as Gzip or Deflate) can shrink already-compressed video/audio bytes inside a single offline `.html` file without re-encoding (which would be lossy and slow in the browser).
- Therefore, achieving **true lossless size reduction** required attacking the **encoding overhead (+33% Base64)**, **binary metadata**, and **duplication**, rather than degrading media quality.

---

### The Solution Implemented

A dual-export lossless architecture was built across [mediaOptimizer.ts](client/src/services/mediaOptimizer.ts), [htmlExporter.ts](client/src/services/htmlExporter.ts), and [DocumentEditorPage.tsx](client/src/pages/DocumentEditorPage.tsx):

#### A. Lossless Binary Metadata Stripping (`stripLosslessMetadata`)
Instead of decoding images onto a `<canvas>` and re-encoding them (which alters pixels or loses quality on JPEGs), metadata is stripped **directly at the binary byte level**:
- **JPEG (`stripJpegMetadata`)**: Walks JPEG marker segments from `SOI` (`0xFF 0xD8`), drops non-pixel metadata segments (`APP1` EXIF/XMP/thumbnails, `APP12`, `APP13` IPTC, `COM` comments), preserves color profiles (`APP2` ICC) and framing/quantization tables, and copies the `SOS` (`0xFF 0xDA`) entropy-coded scan stream **verbatim**.
- **PNG (`stripPngMetadata`)**: Walks PNG chunks (`IHDR`, `IDAT`, `IEND`, etc.) and drops metadata-only chunks (`tEXt`, `zTXt`, `iTXt`, `eXIf`, `tIME`) while preserving all pixel and color-space chunks untouched.
- **Safety Guard**: If parsing hits an unexpected byte or does not strictly reduce byte length, the original bytes are returned untouched.

#### B. Single-File HTML Optimizations (`generateHtml` / `downloadHtml`)
Keeps the **HTML** button producing a single, self-contained offline `.html` file:
1. Runs `optimizeDataUriLossless` on embedded images and canvas drawings.
2. **Media Deduplication**: Counts occurrences of every `data:` URI. If a media asset appears more than once, it is stored **once** in an inline lookup map (`data-media-id`) and hydrated on load via a tiny script; if all media is unique, pure static HTML is emitted with zero JavaScript.
3. **HTML & CSS Minification**: Removes comments and redundant whitespace in embedded styles (`minifyCss`) and block markup.

#### C. Zero-Dependency Lossless ZIP Bundle (`generateHtmlZipBlob` / `downloadHtmlZip`)
Added a **ZIP** export button in [DocumentEditorPage.tsx](client/src/pages/DocumentEditorPage.tsx) alongside **HTML** and **PDF**:
1. Extracts every `data:` URI into raw binary files under `media/asset-1.<ext>`, `media/asset-2.<ext>`, etc. (deduplicating identical assets and applying lossless metadata stripping).
2. Replaces inline Base64 strings in `index.html` with clean relative paths (`./media/asset-1.mp4`, `./media/asset-2.png`), **completely eliminating the ~33% Base64 overhead**.
3. Built a custom, zero-dependency **PKZIP writer (`createZipBlob`)** in TypeScript (~120 lines):
   - Uses the browser-native `CompressionStream('deflate-raw')` API to compress `index.html` and `.svg` files (`DEFLATE`, method `8`).
   - Uses `STORE` (method `0`) for already-compressed binary media (`MP4`, `MP3`, `JPG`, `PNG`), avoiding wasted CPU cycles and memory spikes.
   - Computes standard CRC-32 checksums and emits `Local File Headers`, `Central Directory Headers`, and `End of Central Directory` records with UTF-8 filename support (`0x0800`).

### Verification Results
- Production TypeScript & Vite build (`tsc -b && vite build`) passed with `0` errors.
- Automated test on a document containing all block types, duplicate PNGs (with `tEXt` metadata), and binary MP4 data showed:
  - **Self-contained HTML (`generateHtml`)**: `12,015` bytes (duplicate PNG deduplicated via `data-media-id`, metadata stripped).
  - **ZIP Bundle (`generateHtmlZipBlob`)**: `7,071` bytes total (**~41% smaller** in the test case), with `index.html` compressed from `4,949` → `1,672` bytes and raw binary media stored without Base64 inflation.

---

## 2. Landing Page Visual Polish (Removing Unwanted Glow/Fog)

### The Problem
On the landing page ([LandingPage.tsx](client/src/pages/LandingPage.tsx)), a faint whitish circular fog appeared behind the central headline (`"Organize. Simplify. Achieve."`) and around the floating notebook/pen illustration (`FolderImage.png`), muddying the dark grid background.

### Root Cause
Even though `FolderImage.png` itself had a clean transparent background, multiple CSS effects layered translucent lavender/white gradients:
- `.lp-grid-bg::after` in [landing.css](client/src/pages/landing.css) had `radial-gradient(circle at 50% 50%, rgba(190, 196, 255, 0.08), transparent 65%)` creating a center fog circle.
- `.lp-hero-glow` rendered an extra radial gradient circle behind the hero image.
- `.lp-hero-img` applied `filter: drop-shadow(0 0 40px rgba(190, 196, 255, 0.15))`.
- `.lp-h1` applied `text-shadow: 0 0 80px rgba(190, 196, 255, 0.08)`.

### The Solution
Removed `<div className="lp-hero-glow" />` from [LandingPage.tsx](client/src/pages/LandingPage.tsx) and removed the whitish radial gradient, `drop-shadow`, and `text-shadow` rules from [landing.css](client/src/pages/landing.css), preserving only the crisp `#08080c` grid and dark edge vignette.

---

## 3. Backend CORS Configuration Update

### Context
In [SecurityConfig.java](server/src/main/java/com/taskmanager/api/security/SecurityConfig.java), `corsConfigurationSource()` was updated from `setAllowedOrigins(List.of("*"))` with `setAllowCredentials(false)` to:
- `setAllowedOriginPatterns(List.of("*"))`
- `setAllowCredentials(true)`
- Allowed methods including `PATCH`, and `setAllowedHeaders(List.of("*"))`

In Spring Security, `allowCredentials(true)` cannot be combined with wildcard `allowedOrigins("*")`; switching to `allowedOriginPatterns("*")` allows credentialed cross-origin requests cleanly across local dev and deployed frontends.

---

## How to Explain This in an Interview (30-Second Summary)

> *"In my TaskManager document editor, users can embed images, drawings, audio, and video and export the document as HTML. Initially, exporting created huge files because media was stored as Base64 data URIs—which adds 33% size overhead—and repeated media or image EXIF metadata wasn't stripped. Since video and audio are already compressed, you can't shrink them further inside a single HTML without losing quality. So I solved this losslessly in two ways: first, I wrote a binary-level JPEG/PNG metadata stripper and media deduplicator for single-file HTML export; second, I built a zero-dependency client-side ZIP exporter using the browser's `CompressionStream` API that extracts raw binary media into a `media/` folder and deflates `index.html`, eliminating the 33% Base64 overhead with zero quality loss."*
