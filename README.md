# PDF Toolkit

Firma, compila e sistema i PDF sul tuo computer. Niente account, niente cloud: i file non lasciano mai il computer.

App desktop per macOS (Windows e Linux funzionano), costruita con Tauri 2, React e shadcn/ui.

## Cosa fa

- **Modifica**: testo, data, firma disegnata o caricata, immagini, timbri pronti, spunte, penna libera, linee, frecce, forme, commenti, evidenziatore, rettangolo bianco e oscuramento vero (il contenuto sotto viene rimosso). Ogni elemento si sposta, ridimensiona e ruota.
- **Moduli**: compila i campi esistenti o creane di nuovi (testo, casella di spunta).
- **Testo**: selezionabile, ricerca con ⌘F, evidenzia/sottolinea/barra seguendo il testo, link cliccabili.
- **Pagine**: riordina, ruota, elimina, duplica, inserisci pagine bianche, ritaglia i margini, unisci PDF, dividi, estrai, inverti l'ordine, trova le pagine bianche, crea un PDF da immagini, salva le pagine come PNG.
- **Scansioni**: raddrizza, sbianca lo sfondo, scala di grigi e OCR offline (italiano e inglese) per renderle ricercabili.
- **Timbri su tutte le pagine**: numeri di pagina, intestazione, piè di pagina, filigrana.
- **Salva come**: A4 o 2/4 pagine per foglio, compressione immagini, password, limiti a stampa/copia/modifica, rimozione dei dati nascosti, PDF/A per l'archiviazione (con Ghostscript, vedi sotto), titolo e autore.
- **Documenti**: un editor di testo semplice con modelli pronti (preventivo, fattura di cortesia, contratto, lettera) e blocchi (intestazione aziendale, cliente, voci con totali, pagamento, firma). Si salvano come `.lptk` e si esportano in PDF, anche direttamente nell'editor per firmarli.
- **Assistenti AI**: un server MCP locale (Impostazioni → Assistenti AI) permette a Claude e ad altri assistenti di lavorare sul documento aperto nell'app: leggere, cercare, compilare, firmare (con conferma), timbrare, gestire le pagine, creare documenti dai modelli. Spento di default, solo su 127.0.0.1, con chiave di accesso.
- **Altro**: indice (segnalibri) modificabile, allegati, confronto tra due PDF, apertura dei file firmati .p7m, stampa, annulla/ripeti, file recenti, apertura dal Finder, aggiornamenti automatici.

## Installazione

Scarica il file per il tuo sistema dall'[ultima release](https://github.com/logical-tech/pdf-toolkit/releases/latest).

Su macOS scegli il `.dmg` adatto al processore, che trovi nel menu Apple → **Informazioni su questo Mac**:

- **Apple Silicon** (chip M1 o successivo): il file che termina con `_aarch64.dmg`.
- **Intel**: il file che termina con `_x64.dmg`.

Dopo la prima installazione, gli aggiornamenti arrivano da soli.

### Ghostscript

Il PDF/A e la compressione di caratteri e immagini non JPEG usano [Ghostscript](https://ghostscript.com), un programma separato di Artifex con licenza AGPL-3.0. Non è nei pacchetti di PDF Toolkit. Tutto il resto funziona senza.

Quando serve e manca, l'app apre una finestra con produttore, licenza, sorgente e provenienza, e propone di installarlo. Dopo l'installazione l'operazione richiesta riprende.

| Sistema | Da dove arriva | Come |
| --- | --- | --- |
| Windows | [Release di Artifex](https://github.com/ArtifexSoftware/ghostpdl-downloads/releases), versione 10.08.1, circa 65 MB | L'app controlla lo SHA-512 dell'installer ufficiale e ne estrae Ghostscript in `%LOCALAPPDATA%\it.logicaltech.pdftoolkit\ghostscript`, perché quell'installer non ha una modalità silenziosa. Se mancano le librerie Visual C++, avvia il setup di Microsoft contenuto nello stesso file, che chiede il permesso di amministratore |
| macOS | Homebrew: Artifex [non pubblica una versione per Mac](https://ghostscript.com/releases/gsdnld.html) | `brew install ghostscript`. Senza Homebrew l'app mostra i passi da seguire. Vale anche il Ghostscript di MacPorts |
| Linux | Pacchetti della distribuzione (apt, dnf, zypper, pacman) | L'app usa `pkexec`, che chiede la password. Se manca, mostra le istruzioni |

Stato, versione e rimozione sono in **Impostazioni → Generale**. L'app rimuove solo il Ghostscript che ha installato lei. Per passare a una nuova versione su Windows aggiorna indirizzo, dimensione, SHA-512 e posizioni dei file in `src-tauri/src/ghostscript.rs`: il workflow `Packages` fallisce se non tornano.

## Sviluppo

```bash
pnpm install                                   # copia anche i file di OCR e pdf.js in public
pnpm tauri dev
pnpm test
```

## Pubblicare una versione

1. Alza la versione in `package.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` e `src-tauri/tauri.conf.json`. Se sono cambiate le dipendenze: `pnpm build && node scripts/third-party-licenses.mjs`.
2. Crea e pusha il tag: `git tag v0.2.0 && git push origin v0.2.0`.
3. La GitHub Action compila per macOS (Apple Silicon e Intel), Windows e Linux e crea una release in bozza con `latest.json`.
4. Controlla che tutti i job siano verdi: ognuno apre i pacchetti finali e fallisce se mancano i file di licenza o se trova Ghostscript. Se uno è rosso, la bozza non va pubblicata.
5. Pubblica la bozza: le app installate si aggiornano.

Gli aggiornamenti sono firmati: la chiave privata sta fuori dal repo (`~/.tauri/pdf-toolkit.key`) e nei secret `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. La pubblica è in `src-tauri/tauri.conf.json`.

### Microsoft Store

Il workflow `Microsoft Store package` crea il pacchetto MSIX e lo prova su Windows. Non pubblica nulla: scarica l'artefatto `msix-store` e caricalo in Partner Center.

- In `packaging/msix/identity.json` vanno i valori di Partner Center → **Product identity**. Quelli attuali sono di prova e lo Store li rifiuta.
- Lo stesso programma riconosce di essere nel pacchetto: non cerca aggiornamenti, perché li fa lo Store, e per Ghostscript apre la pagina di Artifex invece di installarlo.

## Licenza

PDF Toolkit è *source-available* con licenza [PolyForm Shield 1.0.0](LICENSE): puoi usarlo anche per lavoro, modificarlo e condividerlo, ma **non per offrire un prodotto concorrente**. Chi ne riceve una copia deve ricevere anche la licenza e la riga `Required Notice`. Fa fede il testo della licenza.

- La licenza copre solo il nostro codice. I componenti inclusi mantengono la propria: vedi [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Ghostscript non è incluso. Chi lo installa, anche dall'app, lo riceve da Artifex, da Homebrew o dalla propria distribuzione con licenza **AGPL-3.0**. I pacchetti fino alla 0.4.1 compresa lo contenevano.
- Le versioni fino alla 0.4.1 compresa mantengono la [licenza precedente, CC BY-NC-SA 4.0](https://github.com/logical-tech/pdf-toolkit/blob/v0.4.1/LICENSE).
