# Componenti di terze parti

Il codice di PDF Toolkit è *source-available* con licenza [PolyForm Shield 1.0.0](https://polyformproject.org/licenses/shield/1.0.0): nei pacchetti è il file `LICENSE.txt`. Copre **solo il nostro codice**. I componenti elencati qui mantengono la propria licenza. Le versioni fino alla 0.4.1 compresa mantengono la licenza precedente, CC BY-NC-SA 4.0.

Ogni pacchetto contiene questo elenco e i testi delle licenze nella cartella `licenses`. Nel repository sono in [licenses](https://github.com/logical-tech/pdf-toolkit/tree/main/licenses).

## Ghostscript (AGPL-3.0)

Tutti i pacchetti includono, come programma separato, **Ghostscript 10.08.0**, usato per l'esportazione in PDF/A e per la compressione dei PDF. Non è modificato e non è collegato al codice dell'app, che lo avvia come processo a parte.

Copyright (C) 2026 Artifex Software, Inc. All rights reserved. Ghostscript è software libero, senza alcuna garanzia, distribuito con la GNU Affero General Public License, versione 3 o successiva: il testo completo è in `AGPL-3.0.txt`.

*Every package includes Ghostscript 10.08.0 as a separate, unmodified program under the GNU AGPL v3 or later. Its complete source code is available at the links below.*

| Pacchetti | Provenienza del programma | Codice sorgente corrispondente |
| --- | --- | --- |
| macOS, Linux | Compilato da noi con `build-ghostscript.sh`, senza patch | [ghostscript-10.08.0.tar.xz](https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/gs10080/ghostscript-10.08.0.tar.xz), SHA-256 `c20492bc8ebb96c87fa2e52a0926e1cda8cde95d66145e018ac713fed5da38cf` |
| Windows | Build ufficiale Artifex [gs10080w64.exe](https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/gs10080/gs10080w64.exe), estratta con `fetch-ghostscript-windows.sh` | [ghostpdl-10.08.0.tar.xz](https://github.com/ArtifexSoftware/ghostpdl-downloads/releases/download/gs10080/ghostpdl-10.08.0.tar.xz), SHA-256 `94943e3c4adb7115d132b3c28b913672f2e62e6a9d802f7e754e716b1634174a` |

I due script sono nella cartella `licenses` di ogni pacchetto e nel repository, in [scripts](https://github.com/logical-tech/pdf-toolkit/tree/main/scripts). Le librerie compilate dentro Ghostscript (FreeType, Little CMS, libjpeg, libpng, zlib, LibTIFF, OpenJPEG, Brotli, jbig2dec e altre; su Windows anche Tesseract e Leptonica) vengono dallo stesso archivio di sorgenti. Licenze: `ghostscript-components.txt`.

This software is based in part on the work of the Independent JPEG Group. Portions of this software are copyright © The FreeType Project (<https://www.freetype.org>). All rights reserved.

## Librerie Microsoft Visual C++ (solo Windows)

`msvcp140.dll`, `vcruntime140.dll` e `vcruntime140_1.dll`, copyright Microsoft Corporation, servono a Ghostscript. Sono distribuite senza modifiche come [file ridistribuibili di Visual Studio](https://learn.microsoft.com/en-us/visualstudio/releases/2026/redistribution#visual-c-runtime-files), con i termini di licenza Microsoft. Non sono coperte né dalla nostra licenza né dalla AGPL.

## Riconoscimento del testo (Apache-2.0)

- tesseract.js 7.0.0 e tesseract.js-core, <https://github.com/naptha/tesseract.js>. Il secondo contiene Tesseract (Apache-2.0) e Leptonica (BSD-2-Clause) compilati in WebAssembly.
- Modelli linguistici italiano e inglese da tessdata (Apache-2.0), pacchetti @tesseract.js-data/ita ed eng

## Librerie

I componenti principali. L'elenco completo, comprese le dipendenze indirette, con versioni, sorgenti e testi è in `npm.txt` (JavaScript, CSS, caratteri) e `rust.txt` (Rust).

| Componente | Licenza |
| --- | --- |
| PDF.js (pdfjs-dist) | Apache-2.0 |
| @cantoo/pdf-lib | MIT |
| pdfmake, pdfkit, fontkit | MIT |
| Tiptap, ProseMirror | MIT |
| Tauri e plugin, libreria standard di Rust | MIT o Apache-2.0 |
| cssparser, dtoa-short, option-ext, selectors (Rust, non modificati) | MPL-2.0 |
| WebView2 Loader (solo Windows) | BSD-3-Clause, testo in `WebView2-loader.txt` |
| React, React DOM | MIT |
| Base UI, shadcn/ui | MIT |
| Tailwind CSS, tailwind-merge, tw-animate-css | MIT |
| class-variance-authority | Apache-2.0 |
| lucide-react | ISC |
| signature_pad, sonner, torph, clsx, next-themes | MIT |

## Caratteri (OFL-1.1)

Geist, Geist Mono e Instrument Serif: testi in `npm.txt`. Roboto, incluso tramite pdfmake: testo in `OFL-1.1-Roboto.txt`.

## AppImage (solo Linux)

L'AppImage contiene anche librerie di sistema di Ubuntu 22.04, non modificate e collegate dinamicamente: WebKitGTK, GTK, GLib, GStreamer e altre, in buona parte LGPL. Il copyright e la licenza di ciascuna sono in `usr/share/doc/<pacchetto>/copyright`, i testi comuni in `usr/share/common-licenses`. I sorgenti si trovano su <https://packages.ubuntu.com/source/jammy/>. Per estrarre i file: `./PDF.Toolkit_*.AppImage --appimage-extract`. I pacchetti deb e rpm non contengono queste librerie: usano quelle del sistema.
