const printerSettingModel = require("../models/printerSettingModel");
const directPrint = require("../utils/directPrint");
const { success, error } = require("../utils/response");

const TARGETS = ["cashier", "kitchen"];

// Image bills are only ever this wide on a receipt roll: 80mm = 576 printable
// dots, 58mm = 384. The client sends one of these; anything else is rejected so
// a bad width can never shift the whole raster.
const RASTER_WIDTHS = [384, 576];
const MAX_RASTER_HEIGHT = 4000;   // a very long bill; guards against a runaway image

/**
 * Wrap a 1-bit bitmap (MSB-first, `bytesPerRow` bytes a row, 1 = black) in the
 * ESC/POS raster command GS v 0, split into horizontal bands so even printers
 * with a small raster buffer accept it, then reset + feed + partial-cut.
 */
function buildRaster(width, height, data) {
    const bytesPerRow = Math.ceil(width / 8);
    const xL = bytesPerRow & 0xff, xH = (bytesPerRow >> 8) & 0xff;
    const BAND = 128;   // rows per GS v 0 command
    const chunks = [];
    chunks.push(Buffer.from([0x1b, 0x40]));        // ESC @  reset
    chunks.push(Buffer.from([0x1b, 0x61, 0x00]));  // ESC a 0  align left
    for (let y = 0; y < height; y += BAND) {
        const rows = Math.min(BAND, height - y);
        chunks.push(Buffer.from([0x1d, 0x76, 0x30, 0x00, xL, xH, rows & 0xff, (rows >> 8) & 0xff]));
        chunks.push(data.slice(y * bytesPerRow, (y + rows) * bytesPerRow));
    }
    chunks.push(Buffer.from([0x0a, 0x0a]));                 // feed past the cutter
    chunks.push(Buffer.from([0x1d, 0x56, 66, 0]));          // GS V 66 0  partial cut
    return Buffer.concat(chunks);
}

/**
 * Which physical printer a receipt goes to, given the restaurant's setup.
 *
 *   dual_printer    the kitchen has its own printer, so KOTs go there
 *   cashier_kds     one printer; the kitchen reads a screen, so nothing routes there
 *   single_printer  one printer prints both the bill and the kitchen copy
 *
 * Anything that is not a kitchen ticket on a two-printer setup lands on the
 * cashier printer, which is also the only printer in the other two setups.
 */
function resolvePrinter(setting, target) {
    if (target === "kitchen" && setting.printer_mode === "dual_printer") {
        return { name: setting.kitchen_printer, label: "kitchen printer" };
    }
    return { name: setting.cashier_printer, label: "cashier printer" };
}

// POST /api/print   { text, target: "cashier" | "kitchen" }
exports.print = (req, res) => {
    const restaurantId = req.user.restaurant_id;

    if (!restaurantId) {
        return error(res, "Restaurant context required.", 400);
    }

    const { text, target } = req.body || {};

    if (!TARGETS.includes(target)) {
        return error(res, `target must be one of: ${TARGETS.join(", ")}.`, 400);
    }
    if (typeof text !== "string" || !text.trim()) {
        return error(res, "Nothing to print.", 400);
    }

    // Answer before touching the database when this node cannot print at all, so
    // the cashier screen falls back to the browser dialog immediately.
    if (!directPrint.canPrint()) {
        return error(res, "This server cannot print directly — it is not the till PC.", 501);
    }

    printerSettingModel.getPrinterSetting(restaurantId, (err, data) => {
        if (err) return error(res, err.message, 500);

        const setting = data.setting || {};
        const { name, label } = resolvePrinter(setting, target);

        if (!name) {
            return error(
                res,
                `No ${label} is set. Choose one on the cashier's Printer page.`,
                409
            );
        }

        directPrint.printText(name, text, (printErr, result) => {
            if (printErr) {
                console.error("Direct print failed:", printErr.detail || printErr.message);
                return error(res, printErr.userMessage || "Could not print.", 502);
            }
            return success(res, `Printed to ${result.printer}.`, {
                printer: result.printer,
                target
            });
        });
    });
};

// POST /api/print/image  { target, width, height, mono: base64(1-bit bitmap) }
//
// The till renders the bill to an image (so it prints in the app's own font,
// matching the on-screen preview, instead of the printer's blocky built-in
// font) and sends the 1-bit bitmap here. We wrap it in ESC/POS raster and spool
// it to the same cashier printer. The caller falls back to text printing (POST
// /api/print) if this path is unavailable or fails.
exports.printImage = (req, res) => {
    const restaurantId = req.user.restaurant_id;
    const b = req.body || {};
    const IMG = "[print-image]";
    // Log every request so the till's server.log shows the full image-print path,
    // not just hard failures. Any reject below also gets logged with its reason.
    console.log(
        `${IMG} request rid=${restaurantId} target=${b.target} ` +
        `width=${b.width} height=${b.height} monoLen=${(b.mono || "").length}`
    );
    const reject = (msg, code) => {
        console.log(`${IMG} REJECT ${code}: ${msg}`);
        return error(res, msg, code);
    };

    if (!restaurantId) {
        return reject("Restaurant context required.", 400);
    }

    const { target, width, height, mono } = b;

    if (!TARGETS.includes(target)) {
        return reject(`target must be one of: ${TARGETS.join(", ")}.`, 400);
    }
    if (!RASTER_WIDTHS.includes(Number(width))) {
        return reject("Unsupported receipt width.", 400);
    }
    const h = Number(height);
    if (!Number.isInteger(h) || h < 1 || h > MAX_RASTER_HEIGHT) {
        return reject("Bad receipt height.", 400);
    }
    if (typeof mono !== "string" || !mono) {
        return reject("Nothing to print.", 400);
    }

    let data;
    try {
        data = Buffer.from(mono, "base64");
    } catch (_) {
        return reject("Bad image data.", 400);
    }
    const bytesPerRow = Math.ceil(Number(width) / 8);
    if (data.length !== bytesPerRow * h) {
        return reject(
            `Image data size does not match width/height. ` +
            `got=${data.length} expected=${bytesPerRow * h}`,
            400
        );
    }

    if (!directPrint.canPrint()) {
        return reject("This server cannot print directly — it is not the till PC.", 501);
    }

    printerSettingModel.getPrinterSetting(restaurantId, (err, result) => {
        if (err) return error(res, err.message, 500);

        const setting = result.setting || {};
        const { name, label } = resolvePrinter(setting, target);
        if (!name) {
            return reject(`No ${label} is set. Choose one on the cashier's Printer page.`, 409);
        }
        console.log(`${IMG} printing to "${name}" (${label}) ${width}x${h}`);

        let bytes;
        try {
            bytes = buildRaster(Number(width), h, data);
        } catch (e) {
            console.error("Raster build failed:", e);
            return error(res, "Could not build the receipt image.", 500);
        }

        directPrint.printRaster(name, bytes, (printErr, printed) => {
            if (printErr) {
                console.error("Image print failed:", printErr.detail || printErr.message);
                return error(res, printErr.userMessage || "Could not print.", 502);
            }
            return success(res, `Printed to ${printed.printer}.`, { printer: printed.printer, target });
        });
    });
};
