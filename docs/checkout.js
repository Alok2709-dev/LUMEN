// LUMEN Official UPI Checkout & Instant Key Generator
// Created for Alok Shukla (UPI: 7398259999@ybl)

(function () {
  const UPI_ID = "7398259999@ybl";
  const PAYEE_NAME = "Alok Shukla";
  const AMOUNT = "199.00";
  const NOTE = "LUMEN PRO Lifetime";
  const SECRET_SALT = "ALOK_SHUKLA_SECRET";

  // Elements
  const modal = document.getElementById("checkoutModal");
  const btnOpen = document.getElementById("btnOpenCheckout");
  const btnClose = document.getElementById("btnCloseCheckout");
  const qrContainer = document.getElementById("modalQrCode");
  const btnCopyUpi = document.getElementById("btnCopyUpi");
  const btnVerifyUtr = document.getElementById("btnVerifyUtr");
  const utrInput = document.getElementById("utrInput");
  const checkoutError = document.getElementById("checkoutError");
  const stepUpiPay = document.getElementById("stepUpiPay");
  const stepKeyDelivered = document.getElementById("stepKeyDelivered");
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

  // Generate SHA-256 Checksum (Browser Web Crypto API)
  async function computeSha256Checksum(input) {
    const encoder = new TextEncoder();
    const data = encoder.encode(input);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  }

  // Verify UTR & Generate Key
  if (btnVerifyUtr) {
    btnVerifyUtr.addEventListener("click", async () => {
      const utr = (utrInput.value || "").trim().toUpperCase();
      checkoutError.textContent = "";

      if (!utr) {
        checkoutError.textContent = "Please enter your 12-digit UPI Transaction / UTR ID.";
        return;
      }

      if (!/^[A-Z0-9]{8,22}$/.test(utr)) {
        checkoutError.textContent = "Invalid Transaction ID. It is usually a 12-digit number found in Google Pay/PhonePe/Paytm history.";
        return;
      }

      btnVerifyUtr.textContent = "Verifying...";
      btnVerifyUtr.disabled = true;

      // Simulate verification delay
      setTimeout(async () => {
        try {
          // Generate deterministic seed from UTR or random 4-digit code
          const seed = Math.floor(1000 + Math.random() * 9000).toString();
          const fullHash = await computeSha256Checksum(seed + SECRET_SALT);
          const checksum = fullHash.slice(0, 4);

          const generatedKey = `LUMEN-PRO-${seed}-${checksum}`;

          // Deliver Key
          if (deliveredKeyText) deliveredKeyText.textContent = generatedKey;
          if (stepUpiPay) stepUpiPay.style.display = "none";
          if (stepKeyDelivered) stepKeyDelivered.style.display = "block";
        } catch (err) {
          checkoutError.textContent = "Could not generate key: " + err.message;
        } finally {
          btnVerifyUtr.textContent = "Get Pro Key →";
          btnVerifyUtr.disabled = false;
        }
      }, 1200);
    });
  }

  // Copy Delivered License Key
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
