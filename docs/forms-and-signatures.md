# Forms and signatures

Folio can fill interactive PDF forms and place signatures, then save a copy with
everything baked in. This page explains how both work today and what is planned.

Signing is delivered in two phases, both now available:

1. **Ink / visual signatures.** Draw, type, or upload a signature and place it on
   the page. This is what most people mean by "sign this PDF."
2. **Cryptographic digital signatures.** Certificate-based (PKCS#7 detached)
   signing, like Acrobat's "Sign with a Digital ID," plus basic verification of
   existing signatures. See [Cryptographic digital signatures](#cryptographic-digital-signatures).

## Filling forms

PDFs with an AcroForm (text fields, checkboxes, radio buttons, dropdowns, list
boxes) render as real, interactive fields directly over the page.

- Rendering is handled by PDF.js. For each page the engine calls
  `renderAnnotationLayer(pageNumber, container, { scale, signal, annotationCanvases })`,
  which builds the PDF.js annotation layer with `renderForms: true`. The fields
  are native HTML inputs, so they are focusable, keyboard-operable, and exposed
  to screen readers.
- Checkbox and radio glyphs are not part of the input: PDF.js paints each
  state (checked, unchecked) onto a small canvas of its own, and its CSS shows
  whichever matches the input. Those canvases are produced by the *page* render
  and placed by the *layer* render, so `Page.tsx` creates one
  `AnnotationCanvasMap` per render pass and passes the same map to
  `renderPage` and `renderAnnotationLayer`. Without it PDF.js bakes the glyphs
  into the page as loaded, and ticking a box changes its value but never its
  picture. The map is single-use: the layer empties it as it places the
  canvases.
- Because those inputs already display each field's value, the page raster must
  leave the widgets out, which is what `renderPage({ overlayForms: true })` does.
  Otherwise PDF.js paints the value into the canvas as well and the two copies
  show through each other as doubled text. Thumbnails have no input overlay, so
  they omit the flag and keep the values in the raster.
- Field edits are written into the document's `annotationStorage` (managed by
  PDF.js) as you type or toggle. Nothing is written to disk until you save.
- The field layer sits above the text layer (`z-index: 3`) so fields are
  clickable, while the layer itself is `pointer-events: none` between fields, so
  text selection elsewhere on the page still works.
- In dark mode the fields are re-inked to match the inverted page, and the
  glyph canvases are inverted with it; see
  [theming.md](theming.md#form-fields-in-dark-mode).

To detect whether a document has fillable fields, the engine exposes
`hasFormFields()`, and `getPendingEditCount()` reports how many fields have
unsaved edits.

## Signatures

Open the signature dialog from the Sign menu or the
Signatures sidebar tab, or run the `sign.addSignature` command. You can create a
signature three ways:

- **Draw** on a canvas with a mouse, pen, or finger. The drawing is trimmed to
  its ink bounds and exported as a transparent PNG.
- **Type** your name and choose a script, serif, or sans style. The text is
  rendered to a PNG. The last few names you signed with are offered as chips and
  the most recent one is prefilled, so a returning user never retypes their
  name. Only the text and chosen font are remembered (in `localStorage`, keyed
  `folio.signatures.recentNames`), never the rendered image, and the list is
  global rather than per document.
- **Upload** a PNG or JPEG image of a signature.

*Place on page* closes the dialog and arms click-to-place: the next click on a
page drops the signature centered on that point. Escape, the banner's *Cancel*,
or a click anywhere off a page backs out, and its *Place in the middle* drops
the signature in the center of the current page without a click on it — the
keyboard path into the tool (see
[accessibility.md](accessibility.md#keyboard-shortcuts)). On the page you can:

- **Drag** it to reposition (drag the image).
- **Resize** it from the corner handle (aspect ratio is preserved).
- **Delete** it with the button that appears on hover, or from the Signatures
  panel.

Signatures are stored per document in a local sidecar (keyed by a SHA-256 of
the file as opened), exactly like annotations, so they persist across sessions
without touching the PDF itself; they are only written into the document when
you save.

The key is a hash of the whole file, not the PDF's internal ID, because every
copy filled from the same blank form carries the same ID: keyed on that, a
signature placed on one person's W-4 reappeared on the next W-4 opened. The
trade-off is that a file re-saved by another program (same ID, different
bytes) no longer finds the placements Folio kept for it; losing unsaved
placements that way is safer than putting them on the wrong document.

Folio releases up to 0.8.1 keyed the sidecar on the shared ID. When a file turns
up with saved state under that old key and none of its own, Folio shows a
banner: **Apply to this file** moves the old entries to this file, **Discard**
deletes them. Folio cannot tell which file from the template they were placed
on, so the choice is yours, and either way the next file from the same
template opens clean rather than asking again. Deciding has to wait for a
page operation in progress, and the banner goes away once one lands, since
the old entries describe the page order the file opened with; reopening the
file offers them again. If the browser's storage is too full to make the
copy, nothing is deleted and the banner stays.

### How signatures are stored and coordinates

A signature is `{ id, pageNumber, dataUrl, rect, createdAt }`, where `rect` is
normalized to the page (fractions from 0 to 1, top-left origin) so it survives
zoom. On save, each rect is converted to PDF user space (bottom-left origin)
when the image is stamped.

## Saving

Run **Save** (`Ctrl/Cmd + S`, the toolbar Save button, or the `file.save`
command) or **Save a copy…** (`Ctrl/Cmd + Shift + S`, `file.saveAs`). Either
way, Folio produces the output in two stages (see
`src/features/export/saveDocument.ts`):

1. PDF.js `saveDocument()` writes the filled form values into a fresh PDF.
2. If there is anything else to bake, [pdf-lib](https://pdf-lib.js.org) loads
   those bytes once and stamps, in order: the invisible OCR text layer, placed
   edits (text boxes, images, and check marks), signature images, and review
   annotations (highlights and sticky notes, written as real `/Highlight` and
   `/Text` annotations, not flattened graphics). When none of those are
   present, the step-1 bytes are returned as-is.

Step 2 also mints a fresh trailer `/ID` whenever it runs, so a baked export is
a new document to any reader, not another revision of the source. Folio's own
sidecar is keyed on the file's bytes rather than its `/ID` (see above), so a
reopened export, whose bytes differ from the source's, starts with no sidecar
of its own either way, and nothing is painted twice. One consequence worth
knowing: once you reopen a saved or exported copy, its baked
content (edits, signatures, OCR text, and annotations) is ordinary page
content with no sidecar entry behind it, so it can no longer be dragged,
resized, or deleted the way it could in the source document.

Text edited in place with the **Edit text** tool (see
[editing-and-ocr.md](editing-and-ocr.md#editing-existing-text)) is already part
of the document by this point: each in-place edit commits immediately rather
than waiting for a save, so step 1's fresh PDF already contains it alongside
the filled form values.

Where the result goes depends on the command. **Save** (`Ctrl/Cmd + S`) writes
it back to the file the document was opened from in the desktop app; the write
is atomic (a temp file next to the target, renamed over it), so a failed save
never corrupts the original. When there is no writable origin (the browser
build, fetched URLs, browser drag-and-drop), Save falls back to **Save a
copy…** (`Ctrl/Cmd + Shift + S`), which writes to whatever path you pick in
the native Save dialog (through the Tauri `dialog` plugin plus the Rust
`write_document` command, so the frontend needs no broad filesystem
capability) or downloads in the browser dev build. The suggested copy filename
is the original name with a `(filled)`, `(edited)`, or `(signed)` suffix.

## Cryptographic digital signatures

Beyond visual signatures, Folio can apply a real cryptographic signature (PKCS#7
detached) that PDF readers, including Acrobat, recognize under "Signatures." Open
it from the Sign menu, the Signatures panel ("Digitally sign"),
or the `sign.digitallySign` command.

### Signing identities

A signing identity is a certificate plus its private key, held in a passphrase
protected PKCS#12 (`.p12` / `.pfx`). You can:

- **Import** an existing `.p12` from a certificate authority or your organization
  (enter its passphrase to unlock it).
- **Create a self-signed** identity in the app (name, optional organization, and
  a passphrase). Self-signed certificates are fine for personal use and testing;
  they verify as a valid signature from an untrusted issuer until the recipient
  chooses to trust your certificate.

Saved identities are kept in local storage as their passphrase-protected `.p12`
(the passphrase itself is never stored). You re-enter the passphrase each time
you sign.

### Signing

"Sign and save" first prepares the document (filling forms and stamping any
visual signatures), then computes the CMS SignedData over the whole file with
[@signpdf](https://github.com/vbuch/node-signpdf) (with WebCrypto and pkijs) and writes a
`(signed)` copy. Because a digital signature covers the entire file, signing is
the last step: any later edit invalidates it, so Folio always saves to a new file
rather than modifying the open one.

### Verifying signatures

When you open a signed PDF, the Signatures panel lists each digital signature
with the signer's name (from the certificate), the signing time, and a badge:
**No changes after signing** when nothing follows the signed byte range, and
**Changed after signing** when something does.

That badge is structural, not cryptographic, and it is worth being precise
about what it proves. It compares the signature's declared byte range against the
file: the verdict is clean only when the file ends where the range says the
signed content ends, with nothing but whitespace after it. So it catches content
appended after signing, which is what an incremental edit to a signed PDF looks
like. It does not catch a change made *inside* the signed range, because the CMS
digest is never computed: edit signed bytes in place and the range, the file
length, and the verdict are all unchanged. Read the clean verdict as "nothing was
added after the signature", not as "the signed content is intact". Full
certificate-chain trust validation and CMS digest verification, which are what
would close that gap, are not yet performed (see Limitations).

The scanner reads the byte ranges out of the file, so it treats them as hostile
input rather than as facts. Two rules matter for that verdict:

- **A range that ends past the end of the file is not a pass.** It describes
  bytes that do not exist, so there is nothing after it to inspect and the check
  would otherwise come back clean by default. A `/ByteRange` claiming to sign
  more than the file contains earns the *changed* verdict, not the clean one.
- **The scan is bounded.** It reads only small windows around each signature
  dictionary and caps how many candidate sites it will examine, because it runs
  on the main thread while the document is opening. A file made of nothing but
  repeated signature markers cannot use that to stall the UI. The cost of the cap
  is that a signature hidden behind hundreds of decoy markers goes unreported,
  which is the right way round: detection here is advisory, so failing to report
  is safe where freezing the app is not.

Detection runs on the bytes *before* they are handed to the PDF.js worker, since
that transfer detaches the array on the main thread. That ordering is why the
engine no longer keeps a second full copy of every open file.

### Where the crypto runs, and security

Keys and signatures are WebCrypto (RSA 2048, RSASSA-PKCS1-v1_5, SHA-256).
Certificates are built with @peculiar/x509. `pkcs12.ts` reads and writes the
.p12 container (asn1js plus WebCrypto; 3DES from des.js, since WebCrypto has
none) and `cmsSigner.ts` builds the detached CMS SignedData with pkijs for
@signpdf. .p12 files written by older Folio versions (node-forge, 3DES) import
and sign unchanged; a fixture under `src/features/signing/__fixtures__/` guards
that. Reading also accepts PBES2/AES .p12 files (OpenSSL 3 default) with a
SHA-1, SHA-256, SHA-384 or SHA-512 MAC, BER chunked content, and the one byte
per character password encoding node-forge used for AES; legacy RC2-40
encrypted .p12 files are not supported.

Signing currently runs in the app's front-end (WebView) using the mature,
open-source @signpdf, @peculiar/x509 and pkijs libraries on top of WebCrypto
(node-forge was removed). This is portable and verifiable,
but private-key material passes through the WebView. Moving signing into the Rust
backend with OS-keychain-backed key storage is planned; the code is isolated
behind `src/features/signing/` so that change will not affect the rest of the
app.

## Accessibility

- Form fields are native inputs: full keyboard operation and screen-reader
  labels come from the PDF.
- The signature dialog is a focus-trapped modal, dismissible with `Escape`.
- Placed signatures work from the keyboard: `Tab` to one, then the arrow keys move
  it, `+` and `-` resize it, and `Delete` removes it (see
  [accessibility.md](accessibility.md#nudging-a-placed-overlay)).

## Limitations (current)

- Cryptographic signing uses PKCS#7 detached signatures. Certificate-chain trust
  validation, full CMS digest verification, PAdES-specific profiles, and embedded
  timestamps (RFC 3161) are not yet implemented; verification reports the signer,
  signing time, and whether anything was appended after signing. Without the CMS
  digest it cannot tell you that the signed content itself is unmodified.
- Signing runs in the WebView today; a Rust/OS-keychain backend is planned.
- A signature placed on a page, then rotated with [page operations](page-operations.md#rotation-and-what-is-placed-on-a-page),
  keeps its position but not its orientation: it lands in the right spot, still
  drawn upright, in a box whose proportions have swapped rather than turning
  with the page.

## Roadmap

- Certificate-chain trust validation and full CMS digest verification, with a
  trust panel. RSA checks must go through WebCrypto (`crypto.subtle.verify`), never a
  JS PKCS#1 v1.5 implementation; node-forge's accepted forged signatures
  (GHSA-86w9-cpqp-85rv), which is why it is gone. See the header of
  `src/features/signing/verify.ts`.
- Embedded timestamps (RFC 3161) and PAdES profiles.
- Move signing to a Rust backend with OS-keychain-backed key storage.
- Optional flattening of form fields on export.
- Creating and editing form fields (not just filling them).
- A per-item orientation on placed overlays, so rotating the page underneath a
  signature turns the signature with it rather than only moving it.

See [ROADMAP.md](../ROADMAP.md) for how this fits the broader plan.
