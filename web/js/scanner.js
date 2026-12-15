// Camera barcode scanner (uses the browser's BarcodeDetector, available in the Android WebView / Chrome).
//   const code = await Scanner.scan();   // string, or null when cancelled / not supported
import { UI } from './ui.js';

export const Scanner = {
  supported() {
    return 'BarcodeDetector' in window && !!navigator.mediaDevices?.getUserMedia;
  },

  async scan() {
    if (!this.supported()) {
      await UI.alert('Camera scanning is not available on this device. Type the barcode instead.');
      return null;
    }

    let formats = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'qr_code'];
    try {
      const ok = await window.BarcodeDetector.getSupportedFormats();
      formats = formats.filter((f) => ok.includes(f));
    } catch (e) { /* use the default list */ }
    const detector = new window.BarcodeDetector({ formats });

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
    } catch (e) {
      await UI.alert('The camera could not be opened. Allow camera access for QuickSell POS in the phone settings.');
      return null;
    }

    return new Promise((resolve) => {
      const wrap = document.createElement('div');
      wrap.className = 'm-scanner';
      wrap.innerHTML = `
        <video class="m-scanner-video" autoplay playsinline muted></video>
        <div class="m-scanner-frame"></div>
        <p class="m-scanner-hint">Point the camera at the barcode</p>
        <button type="button" class="m-scanner-close" aria-label="Close">&times;</button>`;
      document.body.appendChild(wrap);
      const video = wrap.querySelector('video');
      video.srcObject = stream;

      let done = false;
      let loop = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearInterval(loop);
        stream.getTracks().forEach((t) => t.stop());
        wrap.remove();
        resolve(value);
      };
      wrap.querySelector('.m-scanner-close').onclick = () => finish(null);

      loop = setInterval(async () => {
        if (done || video.readyState < 2) return;
        try {
          const found = await detector.detect(video);
          if (found && found.length) {
            try { navigator.vibrate?.(40); } catch (e) { /* ignore */ }
            finish(found[0].rawValue);
          }
        } catch (e) { /* frame not ready */ }
      }, 220);
    });
  },
};
