import assert from "node:assert/strict";
import { test } from "node:test";
import { getDocument } from "pdfjs-dist";
import { fatturaToPdf, isFattura } from "./fattura.ts";

const b64 = (s: string) => Buffer.from(s).toString("base64");
const body = (kind: string, number: string, total: string) => `
  <FatturaElettronicaBody>
    <DatiGenerali><DatiGeneraliDocumento><TipoDocumento>${kind}</TipoDocumento><Divisa>EUR</Divisa><Data>2026-03-09</Data><Numero>${number}</Numero>
      <DatiRitenuta><ImportoRitenuta>200.00</ImportoRitenuta></DatiRitenuta><ImportoTotaleDocumento>${total}</ImportoTotaleDocumento></DatiGeneraliDocumento></DatiGenerali>
    <DatiBeniServizi>
      <DettaglioLinee><NumeroLinea>1</NumeroLinea><Descrizione>Consulenza &amp; analisi</Descrizione><Quantita>2.50</Quantita><PrezzoUnitario>400.00</PrezzoUnitario><PrezzoTotale>1000.00</PrezzoTotale><AliquotaIVA>22.00</AliquotaIVA></DettaglioLinee>
      <DettaglioLinee><NumeroLinea>2</NumeroLinea><Descrizione>Marca da bollo</Descrizione><PrezzoUnitario>2.00</PrezzoUnitario><PrezzoTotale>2.00</PrezzoTotale><AliquotaIVA>0.00</AliquotaIVA><Natura>N1</Natura></DettaglioLinee>
      <DatiRiepilogo><AliquotaIVA>22.00</AliquotaIVA><ImponibileImporto>1000.00</ImponibileImporto><Imposta>220.00</Imposta></DatiRiepilogo>
    </DatiBeniServizi>
    <DatiPagamento><DettaglioPagamento><ModalitaPagamento>MP05</ModalitaPagamento><DataScadenzaPagamento>2026-04-30</DataScadenzaPagamento><ImportoPagamento>1022.00</ImportoPagamento><IBAN>IT60X0542811101000000123456</IBAN></DettaglioPagamento></DatiPagamento>
    <Allegati><NomeAttachment>rapporto.pdf</NomeAttachment><FormatoAttachment>PDF</FormatoAttachment><Attachment>${b64("%PDF-finto")}</Attachment></Allegati>
    <Allegati><NomeAttachment>ore.csv</NomeAttachment><FormatoAttachment>CSV</FormatoAttachment><Attachment>${b64("ore;2")}</Attachment></Allegati>
  </FatturaElettronicaBody>`;
const xml = new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<p:FatturaElettronica versione="FPR12" xmlns:p="http://ivaservizi.agenziaentrate.gov.it/docs/xsd/fatture/v1.2">
  <FatturaElettronicaHeader>
    <DatiTrasmissione><CodiceDestinatario>ABC1234</CodiceDestinatario></DatiTrasmissione>
    <CedentePrestatore><DatiAnagrafici><IdFiscaleIVA><IdPaese>IT</IdPaese><IdCodice>01234567890</IdCodice></IdFiscaleIVA><Anagrafica><Denominazione>Venditore Srl</Denominazione></Anagrafica></DatiAnagrafici><Sede><Indirizzo>Via Roma</Indirizzo><NumeroCivico>1</NumeroCivico><CAP>20121</CAP><Comune>Milano</Comune><Provincia>MI</Provincia><Nazione>IT</Nazione></Sede></CedentePrestatore>
    <CessionarioCommittente><DatiAnagrafici><CodiceFiscale>RSSMRA85T10A562S</CodiceFiscale><Anagrafica><Nome>Mario</Nome><Cognome>Rossi</Cognome></Anagrafica></DatiAnagrafici></CessionarioCommittente>
  </FatturaElettronicaHeader>${body("TD01", "12/A", "1222.00")}${body("TD04", "13/A", "50.00")}
</p:FatturaElettronica>`);

test("an e-invoice becomes a readable PDF with the right people and amounts, and keeps the original XML", async () => {
  assert.ok(isFattura(xml));
  assert.ok(!isFattura(new TextEncoder().encode("<html><body>FatturaElettronica</body></html>")));
  const { pdf, pdfs } = await fatturaToPdf(xml, "IT01234567890_00001.xml");
  const doc = await getDocument({ data: pdf.slice(), verbosity: 0 }).promise;
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) pages.push((await (await doc.getPage(i)).getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join(" ").replace(/\s+/g, " "));
  assert.equal(pages.length, 2, "one page per invoice in the file");
  const seller = pages[0].indexOf("Venditore Srl");
  assert.ok(seller > 0 && seller < pages[0].indexOf("Mario Rossi"), "seller first, then buyer");
  for (const s of ["Fattura n. 12/A", "09/03/2026", "ABC1234", "IT01234567890", "RSSMRA85T10A562S", "Via Roma, 1 · 20121 Milano (MI)", "Consulenza & analisi", "2,5", "400,00 €", "1.000,00 €", "22%", "N1", "220,00 €", "− 200,00 €", "1.222,00 €", "Bonifico · 1.022,00 € · scadenza 30/04/2026 · IBAN IT60X0542811101000000123456"])
    assert.ok(pages[0].includes(s), `${s} in: ${pages[0]}`);
  assert.ok(pages[1].includes("Nota di credito n. 13/A") && pages[1].includes("50,00 €"));

  const files = [...(await doc.getAttachments())!.values()].map((a) => a.filename);
  assert.deepEqual(files.sort(), ["IT01234567890_00001.xml", "ore.csv"]);
  const [id] = [...(await doc.getAttachments())!].find(([, a]) => a.filename.endsWith(".xml"))!;
  assert.deepEqual(new Uint8Array((await doc.getAttachmentContent(id))!), xml);
  assert.deepEqual(pdfs.map((p) => [p.name, new TextDecoder().decode(p.bytes)]), [["rapporto.pdf", "%PDF-finto"], ["rapporto.pdf", "%PDF-finto"]]);
});
