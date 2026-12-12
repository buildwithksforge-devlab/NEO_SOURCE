/**
 * Canonical 80 mm POS receipt PDF renderer.
 *
 * Financial truth still comes exclusively from neo_document_payload().
 * This file owns presentation only:
 * - fixed 80 mm roll width
 * - fixed-width pages with a short final page
 * - receipt-safe wrapping
 * - canonical totals
 * - payment / transaction metadata
 * - KRA eTIMS QR and fiscal metadata where supplied
 *
 * A4 business documents remain in document-pdf.server.ts.
 */

import { PDFDocument, PrintScaling, rgb, type PDFFont } from "pdf-lib";
import { embedDocumentFonts } from "./document-fonts.server";
import QRCode from "qrcode";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/integrations/supabase/types";
import { documentTraceCode } from "./document-trace";
import { receiptQrConfig } from "./receipt-qr";
import { embedDocumentLogo } from "./document-logo.server";
import { documentTaxTotals } from "./document-tax-totals";
import { NEO_SYMBOL_BASE64 } from "./document-symbol";

type ReceiptLine = {
  description?: string | null;
  quantity?: number | string | null;
  unit?: string | null;
  unit_price?: number | string | null;
  discount?: number | string | null;
  tax?: number | string | null;
  total?: number | string | null;
  note?: string | null;
};

type ReceiptTotal = {
  label: string;
  amount: number | string | null;
  emphasis?: boolean;
};

type ReceiptPayload = {
  type?: string;
  branch_id?: string | null;
  document: {
    number?: string | null;
    date?: string | null;
    status?: string | null;
    title?: string | null;
    subtitle?: string | null;
  };
  party?: {
    label?: string | null;
    name?: string | null;
    lines?: (string | null)[];
  };
  lines?: ReceiptLine[];
  totals?: ReceiptTotal[];
  meta?: Record<string, unknown>;
  property?: Record<string, unknown>;
  identity?: Record<string, unknown>;
  generated_at?: string | null;
};

const clean = (value: unknown): string =>
  value === null || value === undefined ? "" : String(value).trim();

const humanLabel = (value: string): string =>
  value
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^./, (c) => c.toUpperCase());

const dateTime = (value: unknown, timeZone: string): string => {
  const raw = clean(value);
  if (!raw) return "";

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;

  const options: Intl.DateTimeFormatOptions = {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone,
    };
  try {
    return parsed.toLocaleString("en-KE", options).replace(",", "");
  } catch {
    return parsed.toLocaleString("en-KE", { ...options, timeZone: "UTC" }).replace(",", "");
  }
};

const money = (value: unknown, currency: string): string => {
  if (value === null || value === undefined || value === "") return "";

  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return clean(value);

  const formatted = new Intl.NumberFormat("en-KE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(numeric);

  return currency ? `${currency} ${formatted}` : formatted;
};

const qty = (value: unknown): string => {
  if (value === null || value === undefined || value === "") return "";

  const numeric = Number(value);

  if (!Number.isFinite(numeric)) return clean(value);

  return new Intl.NumberFormat("en-KE", {
    maximumFractionDigits: 3,
  }).format(numeric);
};

function splitLongWord(
  word: string,
  font: PDFFont,
  size: number,
  width: number,
): string[] {
  if (font.widthOfTextAtSize(word, size) <= width) return [word];

  const parts: string[] = [];
  let part = "";

  for (const character of word) {
    const candidate = `${part}${character}`;

    if (part && font.widthOfTextAtSize(candidate, size) > width) {
      parts.push(part);
      part = character;
    } else {
      part = candidate;
    }
  }

  if (part) parts.push(part);

  return parts;
}

function wrap(
  value: string,
  font: PDFFont,
  size: number,
  width: number,
): string[] {
  const normalised = value.replace(/\s+/g, " ").trim();
  if (!normalised) return [];

  const words = normalised
    .split(" ")
    .flatMap((word) => splitLongWord(word, font, size, width));

  const result: string[] = [];
  let line = "";

  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;

    if (font.widthOfTextAtSize(candidate, size) <= width) {
      line = candidate;
      continue;
    }

    if (line) result.push(line);
    line = word;
  }

  if (line) result.push(line);

  return result;
}

function isScalar(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function scalarText(value: unknown): string {
  if (!isScalar(value)) return "";
  return clean(value);
}

const fiscalKey = (key: string) =>
  /kra|etims|fiscal|control|cu_|signature|invoice_number|invoice_no|receipt_signature/i.test(
    key,
  );

export async function buildThermalReceiptPdf(
  supabase: SupabaseClient<Database>,
  input: { type: "pos_receipt"; id: string },
): Promise<{
  filename: string;
  base64: string;
  documentNumber: string;
}> {
  const { data, error } = await supabase.rpc(
    "neo_document_payload" as never,
    {
      _type: input.type,
      _id: input.id,
    } as never,
  );

  if (error) throw new Error(error.message);

  const payload = data as unknown as ReceiptPayload | null;

  if (!payload) {
    throw new Error("This receipt is not available.");
  }

  const document = payload.document ?? {};
  const property = payload.property ?? {};
  const identity = payload.identity ?? {};
  const metaSource = payload.meta ?? {};
  const lines = Array.isArray(payload.lines) ? payload.lines : [];
  const rawTotals = Array.isArray(payload.totals) ? payload.totals : [];
  const chargedToRoom = document.status === "charged-to-room";

  const documentNumber = clean(document.number) || "Unnumbered";
  const documentTitle = clean(document.title) || "Receipt";

  const propertyName =
    clean(property["name"]) ||
    clean(identity["trading_name"]) ||
    clean(identity["organisation"]) ||
    "Property";

  const propertyAddress = [
    property["address"],
    property["city"],
    property["country"],
  ]
    .map(clean)
    .filter(Boolean)
    .join(", ");

  const propertyPhone = clean(property["phone"]);
  const propertyEmail = clean(property["email"]);

  const taxId = clean(identity["tax_id"]);
  const taxLabel = clean(identity["tax_id_label"]) || "PIN";

  const currency =
    clean(property["currency"]) ||
    clean(identity["currency"]) ||
    "KES";
  const propertyTimeZone = clean(property["timezone"]) || "UTC";

  const partyName = clean(payload.party?.name);

  const qrPayload = clean(metaSource["qr_payload"]);
  const brand = (identity["brand"] ?? {}) as Record<string, unknown>;
  const receiptQr = receiptQrConfig(brand);
  const paymentDetails = ([
    ["M-Pesa Paybill", clean(brand["receiptPaybill"])],
    ["Paybill account", clean(brand["receiptPaybillAccount"])],
    ["M-Pesa Till", clean(brand["receiptTill"])],
    ["Bank", clean(brand["receiptBankName"])],
    ["Account name", clean(brand["receiptBankAccountName"])],
    ["Bank account", clean(brand["receiptBankAccountNumber"])],
    ["Bank reference", clean(brand["receiptBankReference"])],
    ["Payment instructions", clean(brand["receiptPaymentInstructions"])],
  ] as const).filter(([, value]) => Boolean(value));
  const staffLabels: Record<string, string> = {
    waiter: "Served by", "served by": "Served by", cashier: "Received by",
    "collected by": "Received by", "received by": "Received by", "checked by": "Checked by",
  };
  const paymentKeys = new Set(["payment method", "payment status", "payment references", "payment reference", "external reference", "cash tendered", "change due"]);
  const metaKey = (key: string) => key.toLowerCase().replace(/_/g, " ");
  const tableKeys = new Set(["table", "table name", "table number"]);
  const table = Object.entries(metaSource).find(([key, value]) =>
    tableKeys.has(metaKey(key)) && isScalar(value) && scalarText(value));
  const staff = new Map<string, string>();
  for (const [key, value] of Object.entries(metaSource)) {
    const label = staffLabels[metaKey(key)];
    if (label && isScalar(value) && scalarText(value) && !staff.has(label)) staff.set(label, scalarText(value));
  }
  const staffEntries = ["Served by", "Received by", "Checked by"].flatMap((label) => {
    const value = staff.get(label);
    return value ? [[label, value] as const] : [];
  });

  const topMeta = Object.entries(metaSource)
    .filter(
      ([key, value]) =>
        key !== "qr_payload" &&
        !staffLabels[metaKey(key)] &&
        !paymentKeys.has(metaKey(key)) &&
        !tableKeys.has(metaKey(key)) &&
        !fiscalKey(key) &&
        isScalar(value) &&
        scalarText(value),
    )
    .map(([key, value]) => [humanLabel(key), scalarText(value)] as const);

  const paymentMeta = Object.entries(metaSource).filter(([key, value]) =>
    paymentKeys.has(metaKey(key)) && isScalar(value) && scalarText(value)
  ).map(([key, value]) => [humanLabel(key), scalarText(value)] as const);

  const fiscalMeta = Object.entries(metaSource)
    .filter(
      ([key, value]) =>
        key !== "qr_payload" &&
        fiscalKey(key) &&
        isScalar(value) &&
        scalarText(value),
    )
    .map(([key, value]) => [humanLabel(key), scalarText(value)] as const);

  const seenTotalLabels = new Set<string>();
  const uniqueSummaryLabels = new Set(["total", "grand total", "balance", "balance due", "amount due", "paid"]);
  let reachedPaymentRows = false;

  const totals = rawTotals.filter((total) => {
    if (!total) return false;
    if (total.amount === null || total.amount === undefined) return false;

    const label = clean(total.label);
    if (!label) return false;

    const key = label.toLowerCase();

    if (reachedPaymentRows && !uniqueSummaryLabels.has(key)) return true;
    if (seenTotalLabels.has(key)) return false;

    seenTotalLabels.add(key);
    if (key === "total" || key === "grand total") reachedPaymentRows = true;
    return true;
  }).map((total) => {
    if (!chargedToRoom) return total;
    const label = total.label.trim().toLowerCase();
    if (label === "balance") return { ...total, label: "Transferred to guest folio" };
    if (label === "paid") return { ...total, label: "Paid at POS" };
    return total;
  });

  const pdf = await PDFDocument.create();
  pdf.catalog.getOrCreateViewerPreferences().setPrintScaling(PrintScaling.None);
  const { regular, bold } = await embedDocumentFonts(pdf);
  let logoUrl = clean(property["logo_url"]);
  if (!logoUrl && payload.branch_id && typeof supabase.from === "function") {
    const { data: branch } = await supabase.from("branches").select("logo_url")
      .eq("id", payload.branch_id).maybeSingle();
    logoUrl = clean(branch?.logo_url);
  }
  const logo = await embedDocumentLogo(pdf, [logoUrl, clean(brand["logoLight"]), clean(brand["logoDark"])]);

  // 80 mm roll = ~226.77 PDF points.
  const paperWidth = 226.77;
  const margin = 12;
  const contentWidth = paperWidth - margin * 2;
  const amountWidth = 72;
  const itemWidth = contentWidth - amountWidth - 8;
  const itemLineHeight = Math.ceil(Math.max(bold.heightAtSize(8.5), regular.heightAtSize(8.5))) + 1;
  const noteLineHeight = Math.ceil(regular.heightAtSize(7)) + 1;

  const black = rgb(0.05, 0.05, 0.05);
  const muted = rgb(0.12, 0.12, 0.12);
  const rule = rgb(0.12, 0.12, 0.12);

  const pairLines = (label: string, value: string, labelFont: PDFFont, valueFont: PDFFont, labelSize: number, valueSize: number) => {
    const valueWidth = Math.min(contentWidth * 0.55, Math.max(60, valueFont.widthOfTextAtSize(value, valueSize)));
    return {
      labels: wrap(label, labelFont, labelSize, contentWidth - valueWidth - 8),
      values: wrap(value, valueFont, valueSize, valueWidth),
      lineHeight: Math.max(labelSize, valueSize) + 3,
    };
  };
  const pairHeight = (label: string, value: string, labelFont: PDFFont, valueFont: PDFFont, labelSize: number, valueSize: number) => {
    const pair = pairLines(label, value, labelFont, valueFont, labelSize, valueSize);
    return Math.max(1, pair.labels.length, pair.values.length) * pair.lineHeight;
  };
  const metaLabelSize = 8.1;
  const metaValueSize = 8.3;
  const estimateMetaHeight = (entries: readonly (readonly [string, string])[]) =>
    entries.reduce((height, [label, value]) => height + pairHeight(label + ":", value, bold, regular, metaLabelSize, metaValueSize), 0);

  const estimateLineHeight = (line: ReceiptLine) => {
    const description = clean(line.description) || "Item";
    const descriptionLines = wrap(description, bold, 8.5, itemWidth);

    const detailParts: string[] = [];
    const quantity = qty(line.quantity);
    const unitPrice = money(line.unit_price, currency);
    const unit = clean(line.unit);

    if (quantity && unitPrice) {
      detailParts.push(`${quantity}${unit ? ` ${unit}` : ""} × ${unitPrice}`);
    } else if (quantity) {
      detailParts.push(`Qty ${quantity}${unit ? ` ${unit}` : ""}`);
    } else if (unitPrice) {
      detailParts.push(`@ ${unitPrice}`);
    }

    const detailHeight = detailParts.reduce((height, part) => height + wrap(part, regular, 7.1, contentWidth - 5).length * 9, 0);
    const noteHeight = wrap(clean(line.note), regular, 7, itemWidth).length * noteLineHeight;

    return Math.max(1, descriptionLines.length) * itemLineHeight + detailHeight + noteHeight + 7;
  };

  // Reserve a single continuous thermal PDF page.
  // Trim unused space after all receipt content has been drawn.
  const estimatedItemHeight = lines.reduce(
    (height, line) => height + estimateLineHeight(line) + 32,
    0,
  );

  const paperHeight = Math.max(
    841.89,
    estimatedItemHeight + 2600,
  );

  if (paperHeight > 14000) {
    throw new Error(
      "Receipt exceeds the supported single-page PDF height.",
    );
  }

  let page = pdf.addPage([paperWidth, paperHeight]);

  let y = paperHeight - 15;

  const continueRoll = (space: number) => {
    if (y - space < 15) {
      throw new Error(
        "Receipt content exceeded the calculated thermal page height.",
      );
    }
    return false;
  };

  const drawLeft = (
    value: string,
    x: number,
    size: number,
    font: PDFFont = regular,
    color = black,
  ) => {
    page.drawText(value, {
      x,
      y,
      size,
      font,
      color,
    });
  };

  const drawRight = (
    value: string,
    right: number,
    size: number,
    font: PDFFont = regular,
    color = black,
  ) => {
    const width = font.widthOfTextAtSize(value, size);

    page.drawText(value, {
      x: right - width,
      y,
      size,
      font,
      color,
    });
  };

  const drawCentered = (
    value: string,
    size: number,
    font: PDFFont = regular,
    color = black,
  ) => {
    const width = font.widthOfTextAtSize(value, size);

    page.drawText(value, {
      x: Math.max(margin, (paperWidth - width) / 2),
      y,
      size,
      font,
      color,
    });
  };

  const lineRule = (dashed = false) => {
    if (dashed) {
      const dash = 4;
      const gap = 3;
      let x = margin;

      while (x < paperWidth - margin) {
        page.drawLine({
          start: { x, y },
          end: {
            x: Math.min(x + dash, paperWidth - margin),
            y,
          },
          thickness: 0.45,
          color: rule,
        });

        x += dash + gap;
      }
    } else {
      page.drawLine({
        start: { x: margin, y },
        end: { x: paperWidth - margin, y },
        thickness: 0.65,
        color: rule,
      });
    }

    y -= 10;
  };

  const drawWrappedCentered = (
    value: string,
    size: number,
    font: PDFFont,
    lineHeight: number,
    color = black,
  ) => {
    for (const part of wrap(value, font, size, contentWidth)) {
      drawCentered(part, size, font, color);
      y -= lineHeight;
    }
  };

  const drawPair = (label: string, value: string, labelFont: PDFFont, valueFont: PDFFont, labelSize: number, valueSize: number, labelColor = black) => {
    const pair = pairLines(label, value, labelFont, valueFont, labelSize, valueSize);
    const lineCount = Math.max(1, pair.labels.length, pair.values.length);
    for (let index = 0; index < lineCount; index++) {
      continueRoll(pair.lineHeight + 3);
      const left = pair.labels[index];
      const right = pair.values[index];
      if (left) drawLeft(left, margin, labelSize, labelFont, labelColor);
      if (right) drawRight(right, paperWidth - margin, valueSize, valueFont);
      y -= pair.lineHeight;
    }
  };
  const drawMetaEntries = (entries: readonly (readonly [string, string])[]) => {
    for (const [label, value] of entries) drawPair(label + ":", value, bold, regular, metaLabelSize, metaValueSize, muted);
  };

  // ----------------------------------------------------------------
  // PROPERTY IDENTITY
  // ----------------------------------------------------------------

  if (logo) {
    const scaled = logo.scaleToFit(122, 42);
    page.drawImage(logo, { x: (paperWidth - scaled.width) / 2, y: y - scaled.height, ...scaled });
    y -= scaled.height + 12;
  }
  drawWrappedCentered(propertyName, 13, bold, 16);
  const headerNote = clean(brand["receiptHeaderNote"]).slice(0, 160);
  if (headerNote) drawWrappedCentered(headerNote, 8, regular, 11, muted);

  if (propertyAddress) {
    drawWrappedCentered(propertyAddress, 7.5, regular, 9, muted);
  }

  if (propertyPhone) {
    drawCentered(propertyPhone, 7.5, regular, muted);
    y -= 9;
  }

  if (propertyEmail) {
    drawCentered(propertyEmail, 7.5, regular, muted);
    y -= 9;
  }

  if (taxId) {
    drawCentered(`${taxLabel}: ${taxId}`, 7.5, regular, muted);
    y -= 9;
  }

  y -= 3;
  lineRule(true);

  y -= 4;
  drawWrappedCentered("RECEIPT", 10, bold, 13);
  drawWrappedCentered(documentNumber, 8.5, bold, 10);

  lineRule(true);

  // ----------------------------------------------------------------
  // TRANSACTION IDENTITY
  // ----------------------------------------------------------------

  const receiptDate = dateTime(document.date, propertyTimeZone);

  if (receiptDate) {
    drawPair("Date:", receiptDate, bold, regular, 7.5, 7.5, muted);
  }

  if (table) drawPair("Table:", scalarText(table[1]), bold, bold, 8.5, 8.5);

  if (partyName) {
    drawPair(clean(payload.party?.label) || "Guest:", partyName, bold, regular, 7.5, 7.5, muted);
  }

  if (topMeta.length) {
    drawMetaEntries(topMeta);
  }

  y -= 2;
  lineRule(true);

  // ----------------------------------------------------------------
  // ITEMS
  // ----------------------------------------------------------------

  const drawItemHead = () => {
    drawLeft("ITEM", margin, 7.3, bold);
    drawRight("AMOUNT", paperWidth - margin, 7.3, bold);
    y -= 10;
    lineRule(false);
  };
  continueRoll(35 + (lines[0] ? Math.min(estimateLineHeight(lines[0]), paperHeight - 100) : 0));
  drawItemHead();

  for (const line of lines) {
    const reserved = Math.min(estimateLineHeight(line), paperHeight - 90);
    if (continueRoll(reserved + 22)) drawItemHead();
    const description = clean(line.description) || "Item";
    const amount = money(line.total, currency);

    const descriptionLines = wrap(description, bold, 8.5, itemWidth);

    for (const [index, part] of descriptionLines.entries()) {
      if (continueRoll(itemLineHeight + 5)) drawItemHead();
      drawLeft(part, margin, 8.5, index === 0 ? bold : regular);
      if (index === 0 && amount) drawRight(amount, paperWidth - margin, 8.3, bold);
      y -= itemLineHeight;
    }

    const quantity = qty(line.quantity);
    const unitPrice = money(line.unit_price, currency);
    const unit = clean(line.unit);

    const quantityText = [quantity, unit].filter(Boolean).join(" ");
    const detail = quantity && unitPrice ? `${quantityText} × ${unitPrice}` :
      quantity ? `Qty ${quantityText}` : unitPrice ? `@ ${unitPrice}` : "";
    for (const part of wrap(detail, regular, 7.1, contentWidth - 5)) {
      if (continueRoll(14)) drawItemHead();
      drawLeft(part, margin + 5, 7.1, regular, muted);
      y -= 9;
    }

    const note = clean(line.note);

    if (note) {
      for (const part of wrap(note, regular, 7, itemWidth)) {
        if (continueRoll(noteLineHeight + 5)) drawItemHead();
        drawLeft(part, margin + 5, 7, regular, muted);
        y -= noteLineHeight;
      }
    }

    y -= 4;
  }

  continueRoll(24);
  lineRule(true);

  // ----------------------------------------------------------------
  // TOTALS
  // ----------------------------------------------------------------

  let paymentHeading = false;
  let totalShown = false;
  let taxHeading = false;
  for (const { row: total, tax: isTax } of documentTaxTotals(totals)) {
    const label = clean(total.label);
    const value = money(total.amount, currency);

    if (!label || !value) continue;

    const emphasised =
      Boolean(total.emphasis) ||
      /^(total|amount due|balance due|grand total)$/i.test(label);

    const height = pairHeight(emphasised ? label.toUpperCase() : label, value, bold, bold, 10, 10);
    continueRoll(height + 45);
    if (isTax) {
      if (!taxHeading) {
        drawLeft("TAX BREAKDOWN", margin, 7.5, bold);
        y -= 13;
        taxHeading = true;
      }
    }
    if (totalShown && !paymentHeading) {
      drawLeft("PAYMENTS & BALANCE", margin, 7.5, bold);
      y -= 13;
      paymentHeading = true;
    }

    if (emphasised) {
      // A light panel remains legible on monochrome thermal stock.
      page.drawRectangle({ x: margin, y: y - height - 9, width: contentWidth, height: height + 15,
        color: rgb(0.94, 0.94, 0.94), borderColor: black, borderWidth: 0.6 });
      y -= 6;
      totalShown ||= /^(total|grand total)$/i.test(label);
      drawPair(label.toUpperCase(), value, bold, bold, 10, 10);
      y -= 12;
    } else {
      drawPair(label, value, regular, bold, 8, 8);
    }
  }

  if (paymentMeta.length) {
    continueRoll(18 + estimateMetaHeight(paymentMeta));
    if (!paymentHeading) {
      drawLeft("PAYMENTS & BALANCE", margin, 7.5, bold);
      y -= 13;
    }
    drawMetaEntries(paymentMeta);
  }

  if (paymentDetails.length) {
    continueRoll(24 + estimateMetaHeight(paymentDetails));
    y -= 3;
    lineRule(true);
    drawLeft("HOW TO PAY", margin, 7.5, bold);
    y -= 13;
    drawMetaEntries(paymentDetails);
  }

  // ----------------------------------------------------------------
  // FISCAL / KRA eTIMS
  // ----------------------------------------------------------------

  if (fiscalMeta.length || qrPayload) {
    continueRoll(25 + estimateMetaHeight(fiscalMeta) + (qrPayload ? 112 : 0));
    y -= 3;
    lineRule(true);

    drawCentered("KRA eTIMS", 8, bold);
    y -= 12;

    if (fiscalMeta.length) {
      drawMetaEntries(fiscalMeta);
      y -= 2;
    }

    if (qrPayload) {
      try {
        const qrDataUrl = await QRCode.toDataURL(qrPayload, {
          errorCorrectionLevel: "M",
          margin: 1,
          width: 220,
        });

        const encoded = qrDataUrl.split(",", 2)[1] ?? "";
        const qrImage = await pdf.embedPng(
          Buffer.from(encoded, "base64"),
        );

        const qrSize = 82;

        page.drawImage(qrImage, {
          x: (paperWidth - qrSize) / 2,
          y: y - qrSize,
          width: qrSize,
          height: qrSize,
        });

        y -= qrSize + 7;

        drawCentered("Scan to verify", 6.8, regular, muted);
        y -= 10;
      } catch {
        drawCentered(
          "KRA eTIMS QR could not be rendered.",
          6.8,
          regular,
          muted,
        );
        y -= 10;
      }
    }
  }

  if (receiptQr) {
    continueRoll(115);
    try {
      const imageUrl = await QRCode.toDataURL(receiptQr.url, { errorCorrectionLevel: "M", margin: 4, width: 250 });
      const qrImage = await pdf.embedPng(Buffer.from(imageUrl.split(",", 2)[1] ?? "", "base64"));
      lineRule(true);
      drawCentered(receiptQr.caption.toUpperCase(), 8, bold);
      y -= 10;
      const size = 76;
      page.drawImage(qrImage, { x: (paperWidth - size) / 2, y: y - size, width: size, height: size });
      y -= size + 7;
    } catch { /* An invalid QR destination must never block the receipt. */ }
  }

  // ----------------------------------------------------------------
  // PROVENANCE / FOOTER
  // ----------------------------------------------------------------

  const trace = documentTraceCode({
    organizationId: clean(identity["organisation_id"]) || null,
    propertyId: payload.branch_id ?? null,
    documentType: input.type,
    documentNumber,
  });
  const generated = dateTime(payload.generated_at, propertyTimeZone);
  const traceLines = trace ? wrap(trace, regular, 5.7, contentWidth) : [];
  const footerHeight = 4 + 10 + estimateMetaHeight(staffEntries) + (staffEntries.length ? 4 : 0)
    + 12 + traceLines.length * 7 + (generated ? 8 : 0) + 2 + 8 + 8 + 15;
  continueRoll(footerHeight);
  y -= 4;
  lineRule(true);

  if (staffEntries.length) {
    drawMetaEntries(staffEntries);
    y -= 4;
  }

  drawCentered("Thank you for your business.", 8.2, bold);
  y -= 12;

  if (trace) {
    for (const part of traceLines) {
      drawCentered(part, 5.7, regular, muted);
      y -= 7;
    }
  }

  if (generated) {
    drawCentered(`Generated ${generated}`, 5.7, regular, muted);
    y -= 8;
  }

  const footerNote = clean(brand["receiptFooterNote"]).slice(0, 160);
  if (footerNote) {
    continueRoll(wrap(footerNote, regular, 8, contentWidth).length * 11 + 16);
    y -= 4;
    drawWrappedCentered(footerNote, 8, regular, 11, muted);
  }
  continueRoll(32);
  const stamp = await pdf.embedPng(Buffer.from(NEO_SYMBOL_BASE64, "base64"));
  const stampSize = stamp.scaleToFit(10, 10);
  const poweredBy = "Powered by NEØ";
  const creditWidth = regular.widthOfTextAtSize(poweredBy, 6.2);
  const creditX = (paperWidth - stampSize.width - 4 - creditWidth) / 2;
  y -= 2;
  page.drawImage(stamp, { x: creditX, y: y - 2, ...stampSize });
  drawLeft(poweredBy, creditX + stampSize.width + 4, 6.2, regular, muted);
  y -= 8;
  drawCentered(
    "Built by AI, Data & Marketing by Wambui",
    5.7,
    regular,
    muted,
  );
  const unusedPaper = Math.max(0, y - 14);
  if (unusedPaper > 0) {
    page.translateContent(0, -unusedPaper);
    page.setSize(paperWidth, page.getHeight() - unusedPaper);
  }

  pdf.setTitle(`Receipt ${documentNumber}`);
  pdf.setAuthor(clean(identity["organisation"]) || propertyName);
  pdf.setSubject(`POS receipt for ${propertyName}`);
  pdf.setCreationDate(new Date());

  const bytes = await pdf.save();

  const slug =
    `receipt-${documentNumber}`
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "receipt";

  return {
    filename: `${slug}.pdf`,
    base64: Buffer.from(bytes).toString("base64"),
    documentNumber,
  };
}
