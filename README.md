# Packing List Generator (Ferro Nickel test report)

Turns the finished-goods stock sheet into client lots and a TEST REPORT in the client format (Excel + PDF).

## How to use
1. Double-click **Packing List Generator.html**. It opens in your browser and works offline (the libraries are in `lib/`, so keep that folder next to the HTML file).
2. Drop the current stock sheet (.xlsx) on the upload box.
3. Fill in the report details: BC/TC No, Inv No, Date, Vehicle No, Grade.
4. Untick any lot you are not shipping.
5. Click **Test report .xlsx** or **Test report .pdf**. The file goes to your Downloads folder.

Online copy (same tool, inside Claude): https://claude.ai/artifact/Av53KGBKeGKsPaLGqQhnfN

## What the stock sheet needs
- A header row with **HEAT NO**, **WT** (or QTY), **NI**, **P%**. NO. OF PCS is optional and used as a check.
- WT must be the piece weights added up as a formula, e.g. `=36.5+38+36.9+43.1`. Piece A is the first number, B the second, and so on.
- Heats with no NI or P are left out and listed on screen.
- Heats are used in the order of the rows in the sheet.

## Lot rules
- Each lot = the next heat **in full** + pieces from a **balance heat**, to reach the weight window (default 300–350 kg).
- The balance heat is used across lots until finished; only then is the next heat opened as a balance heat.
- If the balance heat runs out mid-lot, the next one tops it up (3 heats). With "2 only", such lots are flagged in red instead.
- A heat that already weighs 300–350 kg ships alone.
- Leftover pieces at the end go into a last lot (can be turned off).
- P % is capped at 0.04 (editable). S %, S kgs and MRV are not shown.
- Split heats are labelled by piece letter: `7149 AB`, `7149 CD`, ...

## Folders
- `samples/` – sample stock sheets, sample output (PDF + Excel), and the reference report format.
- `src/` – source code: `core.js` (reading, lot logic, Excel/PDF output), `template.html` (page), `build.py` (rebuilds the online page).
- `lib/` – ExcelJS 4.4.0, jsPDF 2.5.1, jsPDF-AutoTable 3.8.2.
