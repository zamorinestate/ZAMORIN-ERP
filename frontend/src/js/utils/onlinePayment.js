import { apiGet, apiPost } from "../apiClient.js";
import { openModal, closeModal, showToast } from "../components.js";
import { generateQrSvg } from "./qrCodeGen.js";

const ASK_EVERY_MS = 3000;
const rupees = (paisa) => `₹${(paisa / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;
const clock = (date) => new Date(date).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });

function qrMarkup(request) {
  if (request.imageUrl) {
    return `<img src="${encodeURI(request.imageUrl)}" alt="Payment QR code" style="width:260px;max-width:100%;border-radius:8px;" />`;
  }
  return generateQrSvg(request.payUrl, { size: 240, includeLogo: false });
}

/**
 * Shows a QR code for the exact bill amount and finishes the sale by itself once
 * Razorpay says it is paid. Returns false when online payment is not available,
 * so the caller can take the payment by hand.
 */
export async function openOnlinePaymentModal({ cafeId, amountPaisa, method, onPaid, onByHand }) {
  let status;
  try {
    status = (await apiGet(`/pos/payment-requests?cafeId=${encodeURIComponent(cafeId)}`)).data;
  } catch {
    return false;
  }
  if (!status?.enabled) return false;

  const same = status.unused.find((payment) => payment.amountPaisa === amountPaisa);
  const others = status.unused.filter((payment) => payment !== same);
  let request = null;
  let finished = false;
  let timer = null;

  const stop = () => {
    finished = true;
    clearTimeout(timer);
  };

  // Closing the window withdraws the QR code, so nobody can pay for a sale that was dropped.
  const withdraw = async () => {
    stop();
    if (!request) return;
    try {
      const { data } = await apiPost(`/pos/payment-requests/${encodeURIComponent(request.id)}/cancel`, {});
      if (data.status === "PAID") {
        showToast(`${rupees(amountPaisa)} was paid just before you closed this. Charge the same bill again to use it.`, "warning");
      }
    } catch {
      showToast("The QR code could not be withdrawn. Do not let the customer pay with it.", "warning");
    }
  };

  const modal = openModal({
    title: `${method === "UPI" ? "UPI" : "Card"} payment · ${rupees(amountPaisa)}`,
    maxWidth: "440px",
    cancelLabel: "Cancel payment",
    onCancel: withdraw,
    body: `
      <div style="text-align:center;font-size:13px;">
        ${same ? `
          <div style="background:var(--surface-sunken);border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:12px;">
            <p style="margin:0 0 8px;">${rupees(same.amountPaisa)} was already paid online at ${clock(same.paidAt)} and is not on any bill.</p>
            <button type="button" class="z-btn z-btn-primary z-btn-sm" data-use-paid>Use that payment for this bill</button>
          </div>` : ""}
        ${others.length ? `<p style="margin:0 0 12px;color:var(--muted);">Also paid online but not on a bill yet: ${others.map((p) => `${rupees(p.amountPaisa)} at ${clock(p.paidAt)}`).join(", ")}.</p>` : ""}
        <div data-pay-code style="min-height:120px;display:flex;align-items:center;justify-content:center;">
          <button type="button" class="z-btn z-btn-primary" data-show-code>Show the QR code</button>
        </div>
        <p data-pay-note role="status" style="margin:12px 0;color:var(--muted);"></p>
        <button type="button" class="z-btn z-btn-ghost z-btn-sm" data-by-hand>
          ${method === "UPI" ? "Use the counter QR instead" : "Use the card machine instead"}
        </button>
      </div>
    `,
  });
  const note = modal.querySelector("[data-pay-note]");
  const code = modal.querySelector("[data-pay-code]");

  const finish = async (payment) => {
    stop();
    closeModal(modal);
    await onPaid(payment);
  };

  const ask = async () => {
    if (finished) return;
    if (!modal.isConnected) return void withdraw();
    try {
      const { data } = await apiGet(`/pos/payment-requests/${encodeURIComponent(request.id)}`);
      if (finished) return;
      if (data.status === "PAID") return void finish(data);
      if (data.status === "CLOSED") {
        request = null;
        note.textContent = "This QR code has expired.";
        showStartButton();
        return;
      }
      note.textContent = "Waiting for the customer to pay. The bill is saved by itself.";
    } catch {
      note.textContent = "Checking the payment again…";
    }
    timer = setTimeout(ask, ASK_EVERY_MS);
  };

  const start = async () => {
    code.textContent = "Getting the QR code…";
    try {
      const { data } = await apiPost("/pos/payment-requests", { cafeId, amountPaisa, method });
      request = data;
      if (finished || !modal.isConnected) return void withdraw();
      code.innerHTML = qrMarkup(request);
      note.textContent = request.imageUrl
        ? "Scan with any UPI app."
        : "Scan with the phone camera, then pay by UPI or card.";
      timer = setTimeout(ask, ASK_EVERY_MS);
    } catch (err) {
      note.textContent = err.message || "The QR code could not be made.";
      showStartButton();
    }
  };

  function showStartButton() {
    code.innerHTML = '<button type="button" class="z-btn z-btn-primary" data-show-code>Show the QR code</button>';
    code.querySelector("[data-show-code]").addEventListener("click", start);
  }

  modal.querySelector("[data-use-paid]")?.addEventListener("click", () => finish(same));
  modal.querySelector("[data-by-hand]").addEventListener("click", async () => {
    closeModal(modal);
    await withdraw();
    onByHand();
  });
  showStartButton();
  // A card payment usually goes through the machine, and a waiting payment should be looked at first.
  if (method === "UPI" && !same) start();
  return true;
}
