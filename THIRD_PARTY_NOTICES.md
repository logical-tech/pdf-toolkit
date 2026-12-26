# Componenti di terze parti

Il codice di PDF Toolkit è *source-available* con licenza [PolyForm Shield 1.0.0](https://polyformproject.org/licenses/shield/1.0.0): nei pacchetti è il file `LICENSE.txt`. Copre **solo il nostro codice**. I componenti elencati qui mantengono la propria licenza. Le versioni fino alla 0.4.1 compresa mantengono la licenza precedente, CC BY-NC-SA 4.0.

Ogni pacchetto contiene questo elenco e i testi delle licenze nella cartella `licenses`. Nel repository sono in [licenses](https://github.com/logical-tech/pdf-toolkit/tree/main/licenses).

## Ghostscript: non incluso

I pacchetti non contengono Ghostscript. Il PDF/A e la compressione di caratteri e immagini non JPEG usano quello installato sul computer, che l'app avvia come processo a parte. Se manca, l'app propone di installarlo dalle [release di Artifex](https://github.com/ArtifexSoftware/ghostpdl-downloads/releases) su Windows, da Homebrew su macOS, dai pacchetti della distribuzione su Linux.

Ghostscript è di Artifex Software, Inc., con licenza [GNU AGPL v3 o successiva](https://www.gnu.org/licenses/agpl-3.0.html) o commerciale. I pacchetti fino alla 0.4.1 compresa contenevano Ghostscript 10.08.0: il sorgente è [ghostscript-10.08.0.tar.xz](https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/gs10080/ghostscript-10.08.0.tar.xz) per macOS e Linux, [ghostpdl-10.08.0.tar.xz](https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/gs10080/ghostpdl-10.08.0.tar.xz) per Windows.

## Riconoscimento del testo (Apache-2.0)

- tesseract.js 7.0.0 e tesseract.js-core, <https://github.com/naptha/tesseract.js>. Il secondo contiene Tesseract (Apache-2.0) e Leptonica (BSD-2-Clause) compilati in WebAssembly.
- Modelli linguistici italiano e inglese da tessdata (Apache-2.0), pacchetti @tesseract.js-data/ita ed eng

## Librerie

I componenti principali. L'elenco completo, comprese le dipendenze indirette, con versioni, sorgenti e testi è in `npm.txt` (JavaScript, CSS, caratteri) e `rust.txt` (Rust).

| Componente | Licenza |
| --- | --- |
| PDF.js (pdfjs-dist) | Apache-2.0 |
| OpenJPEG, dentro PDF.js | BSD-2-Clause |
| Decodificatore JBIG2 di PDFium, dentro PDF.js | BSD-3-Clause e Apache-2.0 |
| @cantoo/pdf-lib | MIT |
| pdfmake, pdfkit, fontkit | MIT |
| Tiptap, ProseMirror | MIT |
| Tauri e plugin, libreria standard di Rust | MIT o Apache-2.0 |
| cssparser, dtoa-short, option-ext, selectors (Rust, non modificati) | MPL-2.0 |
| WebView2 Loader (solo Windows) | BSD-3-Clause, testo in `WebView2-loader.txt` |
| React, React DOM | MIT |
| Base UI | MIT |
| shadcn/ui, componenti e stili copiati nel codice | MIT, testo in `shadcn-ui.txt` |
| Tailwind CSS, tailwind-merge, tw-animate-css | MIT |
| class-variance-authority | Apache-2.0 |
| lucide-react | ISC |
| signature_pad, sonner, torph, clsx | MIT |

## Caratteri (OFL-1.1)

Geist, Geist Mono e Instrument Serif: testi in `npm.txt`. Roboto, incluso tramite pdfmake: testo in `OFL-1.1-Roboto.txt`.

## AppImage (solo Linux)

L'AppImage contiene anche librerie di sistema di Ubuntu 22.04, non modificate e collegate dinamicamente: WebKitGTK, GTK, GLib, GStreamer e altre, in buona parte LGPL. Il copyright e la licenza di ciascuna sono in `usr/share/doc/<pacchetto>/copyright`, i testi comuni in `usr/share/common-licenses`. I sorgenti si trovano su <https://packages.ubuntu.com/source/jammy/>. Per estrarre i file: `./PDF.Toolkit_*.AppImage --appimage-extract`. I pacchetti deb e rpm non contengono queste librerie: usano quelle del sistema.
