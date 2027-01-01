// Receipts and GST invoices have their own print layout in the stylesheet, which hides everything
// else on the page. For every other screen that left an empty sheet, so a clean copy of what the
// person is looking at (the open window, or the page) is put on the paper instead.
const OWN_LAYOUT = ".pos-thermal-receipt, .zamorin-corporate-invoice";
const WINDOWS = "#zamorin-global-modal, .modal-backdrop, .modal-overlay, [role='dialog']";

const PRINT_CSS = `
#print-sheet { display: none; }
@media print {
  @page { margin: 12mm !important; }
  body > *:not(#print-sheet) { display: none !important; }
  #print-sheet { display: block !important; }
  #print-sheet, #print-sheet * { visibility: visible !important; overflow: visible !important; max-height: none !important; box-shadow: none !important; animation: none !important; }
  #print-sheet > * { position: static !important; display: block !important; width: 100% !important; max-width: none !important; height: auto !important; margin: 0 !important; padding: 0 !important; border: 0 !important; background: none !important; }
  #print-sheet .z-btn, #print-sheet .btn, #print-sheet [role='tablist'], #print-sheet .no-print { display: none !important; }
  #print-sheet tr { break-inside: avoid; }
}`;

const isShown = (element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";

function whatToPrint() {
  const windows = [...document.querySelectorAll(WINDOWS)].filter(isShown);
  const top = windows[windows.length - 1];
  const within = top || document.querySelector("main") || document.querySelector("#app");
  return within?.querySelector("[data-print-area]") || (top && (top.querySelector(".modal-body") || top.firstElementChild)) || within;
}

function copyForPaper(source) {
  const copy = source.cloneNode(true);
  const typed = copy.querySelectorAll("input, textarea, select");
  source.querySelectorAll("input, textarea, select").forEach((field, index) => {
    const text = field.type === "checkbox" || field.type === "radio" ? (field.checked ? "✓" : "–")
      : field.type === "password" ? "" : field.tagName === "SELECT" ? field.selectedOptions[0]?.textContent || "" : field.value;
    const span = document.createElement("span");
    span.textContent = text;
    typed[index].replaceWith(span);
  });
  const charts = copy.querySelectorAll("canvas");
  source.querySelectorAll("canvas").forEach((canvas, index) => {
    const image = document.createElement("img");
    try {
      image.src = canvas.toDataURL();
    } catch {
      return;
    }
    image.style.maxWidth = "100%";
    charts[index].replaceWith(image);
  });
  return copy;
}

function removeSheet() {
  document.getElementById("print-sheet")?.remove();
  document.getElementById("print-sheet-style")?.remove();
}

export function preparePrintSheet() {
  removeSheet();
  if ([...document.querySelectorAll(OWN_LAYOUT)].some(isShown)) return;
  const source = whatToPrint();
  if (!source) return;
  const style = document.createElement("style");
  style.id = "print-sheet-style";
  style.textContent = PRINT_CSS;
  const sheet = document.createElement("div");
  sheet.id = "print-sheet";
  sheet.setAttribute("aria-hidden", "true");
  sheet.append(copyForPaper(source));
  document.head.append(style);
  document.body.append(sheet);
}

export function enablePagePrinting() {
  window.addEventListener("beforeprint", preparePrintSheet);
  window.addEventListener("afterprint", removeSheet);
}
