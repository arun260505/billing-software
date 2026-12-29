# Swiggy / Zomato online orders — go-live checklist (Stage 5)

What this feature does: the till shows the **Swiggy / Zomato partner dashboard in a
sidebar**. Staff accept + print an order there; the till **captures the printout**
and books it in InWallz as a **Delivery** order (right items, amount, customer),
so stock + reports are correct. No aggregator fee, no API.

Everything is **OFF by default** — a shop only gets it once you switch Swiggy/Zomato
on and set up the item links below. Other shops are untouched.

---

## 0. Deploy the build to the shop's till
- [ ] Backend (hot-patch): `robocopy backend C:\InWallz\app\backend /E /XD node_modules /XF .env`
- [ ] Frontend: copy the new `build/` over `C:\InWallz\app\build`
- [ ] Till shell: copy the rebuilt `InWallzTill.exe` (+ its 3 DLLs + app.ico) over the installed one
- [ ] Restart the backend: `C:\InWallz\nssm.exe restart InWallzServer` (**elevated**) or reboot
- [ ] Boot migrations are idempotent — they add `orders.online_ref` and the
      `online_item_map` table on first start. Check `C:\InWallz\logs\server.log`
      for `online_item_map table` with no error.

## 1. Turn the channel on (owner / admin)
- [ ] Admin → **Settings → Printers & Kitchen → Order Types** → tick **Swiggy / Zomato** → Save.
      (This is the single switch; there is no separate toggle.)

## 2. Log in to the partner dashboards (once per till)
- [ ] Open the till. The **sidebar** appears on the right with a **Swiggy** and/or
      **Zomato** tab. Log in to each (OTP as usual). The login is **saved** — it
      stays logged in across restarts.
- [ ] ⚠️ If the sidebar is blank or shows the wrong page, the partner URL may have
      moved — tell the developer; it's a one-line constant in `InWallzTill.cs`
      (`SWIGGY_URL` / `ZOMATO_URL`).

## 3. Link the menu items (owner / admin) — the important one
- [ ] Admin → **Settings → Online Items**.
- [ ] For every dish you sell online, add a link: **their item name (exactly as it
      prints)** → **your menu item**. e.g. Zomato "Mini Idly" → your "Mini Idly".
- [ ] Re-do this whenever you add/rename an online dish. An order with an **unlinked**
      item will **not** book — the till pops up the missing names to link first.

## 4. Test one order on each platform
- [ ] Place a real test order on Zomato (and Swiggy).
- [ ] It appears in the sidebar (with the platform's own alarm).
- [ ] Tap **Accept**, then **Print**.
- [ ] ✅ The ticket prints **and** a green toast says "Zomato order booked: ORD-… · ₹…".
- [ ] Check Admin → **Orders**: the bill is there, tagged **Online**, with the right
      items + amount, and stock dropped.
- [ ] Print the **same** order again → toast says "already in InWallz" (no duplicate bill). ✅
- [ ] Try an order with an **unlinked** item → the "link these items" popup appears,
      no bill is made. Link it, print again → it books. ✅

## What to watch for (the fragile bits)
- **Capture = on Print.** If staff accept but never print, the order won't reach
  InWallz. Train them: **always print**.
- **If a print doesn't book:** the printout may open in a popup/iframe the hook
  didn't read. Note which platform + screenshot the print view and send to the
  developer to adjust the capture.
- **Prices:** the InWallz bill uses **your menu price**, not Swiggy's customer total
  (which includes their discount/commission). Their total is saved in the bill notes.
- **Cancellations/edits on the platform after printing** are NOT reflected in InWallz.

## Still pending from the owner
- A real **Swiggy** printout sample, to finalise the Swiggy reader (Zomato is verified).
- Decide if you also want InWallz's **own KOT** printed (today: the partner's ticket
  prints, we just record the order).
