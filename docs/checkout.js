// LUMEN Official UPI Checkout & Verified Order Slip Flow
// Created for Alok Shukla (UPI: 7398259999@ybl, WhatsApp: +91 7398259999)

(function () {
  const UPI_ID = "7398259999@ybl";
  const PAYEE_NAME = "Alok Shukla";
  const AMOUNT = "199.00";
  const NOTE = "LUMEN PRO Lifetime";

  // Elements
  const modal = document.getElementById("checkoutModal");
  const btnOpen = document.getElementById("btnOpenCheckout");
  const btnClose = document.getElementById("btnCloseCheckout");
  const qrContainer = document.getElementById("modalQrCode");
  const btnCopyUpi = document.getElementById("btnCopyUpi");
  const btnVerifyUtr = document.getElementById("btnVerifyUtr");
  const payerNameInput = document.getElementById("payerNameInput");
  const payerPhoneInput = document.getElementById("payerPhoneInput");
  const utrInput = document.getElementById("utrInput");
  const checkoutError = document.getElementById("checkoutError");
  const stepUpiPay = document.getElementById("stepUpiPay");
  const stepKeyDelivered = document.getElementById("stepKeyDelivered");
  const summaryOrderRef = document.getElementById("summaryOrderRef");
  const summaryName = document.getElementById("summaryName");
  const summaryUtr = document.getElementById("summaryUtr");
  const btnSendWhatsApp = document.getElementById("btnSendWhatsApp");
  const deliveredKeyText = document.getElementById("deliveredKeyText");
  const btnCopyKey = document.getElementById("btnCopyKey");

  let qrGenerated = false;

  // Open Modal
  if (btnOpen) {
    btnOpen.addEventListener("click", () => {
      if (modal) {
        modal.style.display = "flex";
        initQrCode();
      }
    });
  }

  // Close Modal
  if (btnClose) {
    btnClose.addEventListener("click", () => {
      if (modal) modal.style.display = "none";
    });
  }

  // Close on outside click
  window.addEventListener("click", (e) => {
    if (e.target === modal) {
      modal.style.display = "none";
    }
  });

  // Render QR Code
  function initQrCode() {
    if (qrGenerated || !qrContainer) return;
    const upiLink = `upi://pay?pa=${encodeURIComponent(UPI_ID)}&pn=${encodeURIComponent(PAYEE_NAME)}&am=${encodeURIComponent(AMOUNT)}&cu=INR&tn=${encodeURIComponent(NOTE)}`;

    if (window.QRCode) {
      qrContainer.innerHTML = "";
      new window.QRCode(qrContainer, {
        text: upiLink,
        width: 140,
        height: 140,
        colorDark: "#000000",
        colorLight: "#ffffff",
        correctLevel: window.QRCode.CorrectLevel.M
      });
      qrGenerated = true;
    } else {
      setTimeout(initQrCode, 200);
    }
  }

  // Copy UPI ID
  if (btnCopyUpi) {
    btnCopyUpi.addEventListener("click", () => {
      navigator.clipboard.writeText(UPI_ID).then(() => {
        btnCopyUpi.textContent = "Copied ✓";
        setTimeout(() => {
          btnCopyUpi.textContent = "Copy";
        }, 2000);
      });
    });
  }

  // Submit Order Slip (Verified Flow)
  if (btnVerifyUtr) {
    btnVerifyUtr.addEventListener("click", () => {
      const name = (payerNameInput ? payerNameInput.value : "").trim();
      const phone = (payerPhoneInput ? payerPhoneInput.value : "").trim();
      const utr = (utrInput ? utrInput.value : "").trim().toUpperCase();
      if (checkoutError) checkoutError.textContent = "";

      if (!name || name.length < 2) {
        if (checkoutError) checkoutError.textContent = "Please enter your full name.";
        if (payerNameInput) payerNameInput.focus();
        return;
      }

      if (!phone || phone.replace(/\D/g, "").length < 10) {
        if (checkoutError) checkoutError.textContent = "Please enter a valid 10-digit WhatsApp number.";
        if (payerPhoneInput) payerPhoneInput.focus();
        return;
      }

      if (!utr || utr.length < 8) {
        if (checkoutError) checkoutError.textContent = "Please enter your 12-digit UPI Transaction / UTR ID.";
        if (utrInput) utrInput.focus();
        return;
      }

      if (!/^[A-Z0-9]{8,24}$/.test(utr)) {
        if (checkoutError) checkoutError.textContent = "Invalid Transaction ID format. It is found in your UPI payment history.";
        return;
      }

      btnVerifyUtr.textContent = "Creating Order Slip...";
      btnVerifyUtr.disabled = true;

      setTimeout(() => {
        const orderRef = `LUM-${Math.floor(10000 + Math.random() * 90000)}`;

        if (summaryOrderRef) summaryOrderRef.textContent = orderRef;
        if (summaryName) summaryName.textContent = name;
        if (summaryUtr) summaryUtr.textContent = utr;

        // Build pre-filled WhatsApp message for Alok
        const msg = `Hi Alok! I have paid ₹199 for LUMEN PRO Lifetime License.\n\n• Order Ref: ${orderRef}\n• Name: ${name}\n• Mobile: ${phone}\n• UTR/Ref: ${utr}\n\nPlease verify and send my Pro License Key!`;
        if (btnSendWhatsApp) {
          btnSendWhatsApp.href = `https://wa.me/917398259999?text=${encodeURIComponent(msg)}`;
        }

        // Switch to Order Summary / WhatsApp confirmation view
        if (stepUpiPay) stepUpiPay.style.display = "none";
        if (stepKeyDelivered) stepKeyDelivered.style.display = "block";

        btnVerifyUtr.textContent = "Submit & Request Pro License Key →";
        btnVerifyUtr.disabled = false;
      }, 700);
    });
  }

  // Copy Delivered Key (if shown)
  if (btnCopyKey) {
    btnCopyKey.addEventListener("click", () => {
      const key = deliveredKeyText ? deliveredKeyText.textContent : "";
      if (key) {
        navigator.clipboard.writeText(key).then(() => {
          btnCopyKey.textContent = "Copied ✓";
          setTimeout(() => {
            btnCopyKey.textContent = "Copy Key";
          }, 2000);
        });
      }
    });
  }
})();
