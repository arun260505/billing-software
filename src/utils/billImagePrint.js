// Image (rasterised) bill printing.
//
// A thermal printer prints plain text in its OWN blocky built-in font. To make a
// printed bill look like the on-screen "Live Print Preview" (the app's Courier
// layout), we render that same HTML to a picture and send the picture to the
// printer as an ESC/POS raster instead of as text.
//
// Flow: generateBillHtml -> hidden DOM -> html2canvas -> 1-bit bitmap -> POST
// /api/print/image. The backend wraps it in GS v 0 and spools it to the cashier
// printer. If ANYTHING here fails, the caller falls back to the text path, so a
// bill is never lost to a rendering problem.

import html2canvas from "html2canvas";
import api from "../services/api";
import { generateBillHtml } from "./billPrinter";

// Printable dots across the roll, and the on-screen design width the bill HTML
// is laid out at (its container max-width). The scale between them is the render
// DPI multiplier that keeps the text crisp.
const ROLL = {
    thermal: { dots: 576, design: 320 },
    "thermal-58": { dots: 384, design: 230 },
};

/** Pack a canvas into a 1-bit MSB-first bitmap at exactly `width` dots. */
function canvasToMono(srcCanvas, width) {
    const height = Math.max(1, Math.round(srcCanvas.height * (width / srcCanvas.width)));

    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(srcCanvas, 0, 0, width, height);

    const px = ctx.getImageData(0, 0, width, height).data;
    const bytesPerRow = Math.ceil(width / 8);
    const out = new Uint8Array(bytesPerRow * height);

    // Threshold on luminance. Thermal heads print pure black dots, so antialiased
    // grey edges are rounded to black/white here. 175 keeps Courier text solid
    // without smearing thin strokes into blobs.
    const THRESH = 175;
    for (let y = 0; y < height; y++) {
        const rowBase = y * bytesPerRow;
        for (let x = 0; x < width; x++) {
            const i = (y * width + x) * 4;
            const a = px[i + 3];
            // Transparent -> white (paper).
            const lum = a === 0 ? 255 : 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
            if (lum < THRESH) out[rowBase + (x >> 3)] |= 0x80 >> (x & 7);
        }
    }
    return { width, height, bytes: out };
}

function base64FromBytes(bytes) {
    let bin = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
}

/**
 * Render + print the bill as an image. Resolves on success; REJECTS on any
 * problem (no printer yet, A4, render failure, network) so the caller can fall
 * back. Never throws synchronously.
 *
 * @returns {Promise<{printer?:string}>}
 */
export async function printBillImage({ order = {}, restaurant = {}, format = {} }) {
    const paper = format.paper_size || "thermal";
    if (paper === "a4") {
        // A4 is a full document, not a roll image — keep its own path.
        throw new Error("A4 bills are not printed as an image.");
    }
    const roll = ROLL[paper] || ROLL.thermal;

    if (typeof document === "undefined" || typeof html2canvas !== "function") {
        throw new Error("Image printing is not available here.");
    }

    const html = generateBillHtml({ order, restaurant, format });

    const host = document.createElement("div");
    host.setAttribute("aria-hidden", "true");
    host.style.cssText =
        `position:fixed;left:-10000px;top:0;width:${roll.design}px;` +
        `background:#ffffff;z-index:-1;pointer-events:none;`;
    host.innerHTML = html;
    document.body.appendChild(host);

    try {
        // Let layout settle (fonts, line wrapping) before snapshotting.
        await new Promise((r) => setTimeout(r, 40));

        const canvas = await html2canvas(host, {
            backgroundColor: "#ffffff",
            scale: roll.dots / roll.design,
            width: roll.design,
            windowWidth: roll.design,
            logging: false,
            useCORS: true,
        });

        const mono = canvasToMono(canvas, roll.dots);
        const res = await api.post("/print/image", {
            target: "cashier",
            width: mono.width,
            height: mono.height,
            mono: base64FromBytes(mono.bytes),
        });
        if (!res.data?.success) {
            throw new Error(res.data?.message || "Image print failed.");
        }
        return { printer: res.data?.data?.printer };
    } finally {
        try { document.body.removeChild(host); } catch (_) { /* already gone */ }
    }
}

export default { printBillImage };
