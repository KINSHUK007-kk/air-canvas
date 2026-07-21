# ✷ Air Canvas

Draw in the air with your index finger. A webcam feed is run through **MediaPipe Hands**
for real-time hand-landmark tracking, and your fingertip paints onto an **HTML5 Canvas**.
Ships as a zero-build web app (recommended) **and** a single-file Python version.

---

## Gesture controls

| Gesture | Fingers | What it does |
|---|---|---|
| ☝️ Draw | Index only | Paints with the current color + brush size |
| ✌️ Select | Index + Middle | Selection mode — hover a top-bar chip for ~0.6 s to pick a color/tool, or trigger **Clear**/**Save**. Drawing pauses. |
| 🤏 Select & Move | Pinch (thumb + index) | Pinch **on a shape** to grab just that shape (a violet box shows what's selected), move it anywhere, release to drop. Pinching empty space grabs nothing. |
| ✋ Pen up | Any other pose / lower hand | Ends the current stroke |

> **Object model:** every shape you draw is a separate object. That's what lets
> pinch pick up one shape. Because of this, the **eraser deletes whole shapes** it
> touches (rather than rubbing out pixels) — sweep it over a shape to remove it.

The right-hand panel (colors, Brush/Eraser, stroke slider, Clear/Save, camera toggles)
works with a normal mouse too — handy for testing without perfect lighting.

---

## Option A — Web app (recommended, no install)

**Files:** `index.html`, `style.css`, `app.js`

Because the app requests your webcam, browsers only grant camera access over
`http://localhost` or `https://` — **not** by double-clicking the file (`file://`).
So serve the folder with any tiny static server:

### Using Python (already on most machines)
```bash
cd air-canvas
python -m http.server 8000
```
Then open **http://localhost:8000** and allow camera access.

### Using Node
```bash
cd air-canvas
npx serve .        # or:  npx http-server -p 8000
```

### Using VS Code
Install the **Live Server** extension → right-click `index.html` → *Open with Live Server*.

> Requires an internet connection the first time so MediaPipe can load from the CDN.
> Everything then runs **locally in your browser** — no video ever leaves your machine.
> Works best in Chrome/Edge.

---

## Run on a phone 📱

The web app works in mobile browsers (Chrome on Android, Safari on iOS) — it
auto-detects mobile, uses a lighter model, and adds a **📷 Front / Back** button
to switch cameras. But phones **only allow the camera over HTTPS**, so opening
`http://<your-pc-ip>:8000` from the phone will show a black screen. Use one of:

**1. Quick test — a tunnel (PC keeps serving, phone opens an HTTPS link):**
```bash
# terminal 1: serve the folder
cd air-canvas && python -m http.server 8010
# terminal 2: expose it over https (pick one)
npx localtunnel --port 8010
#   or
cloudflared tunnel --url http://localhost:8010
#   or
ngrok http 8010
```
Open the printed `https://…` URL on your phone and allow the camera.

**2. Permanent — deploy the static folder (free HTTPS URL):**
Drag the `air-canvas` folder onto **app.netlify.com/drop**, or push to
**GitHub Pages**, or run `vercel` in the folder. Open the given URL on the phone.

> Prop the phone up so the **back camera** faces you (tap 📷 to pick Back), or use
> the front camera and draw with your other hand. Watch the neon cursor, not your hand.

## Option B — Python desktop app

**File:** `air_canvas.py`

### 1. Install dependencies
```bash
pip install opencv-python mediapipe numpy
```
> MediaPipe supports Python 3.8–3.12. If `pip install mediapipe` fails, make sure
> you're on a 64-bit Python within that range.

### 2. Run
```bash
python air_canvas.py
```

### On-screen / keyboard controls
- Hover the **top color/tool bar with your index finger** to select (same as the web app).
- ☝️ index finger draws · ✌️ two fingers = selection mode.
- Keyboard: `c` clear · `e` eraser · `b` brush · `s` save PNG · `+`/`-` stroke size · `q` quit.

---

## Feature checklist

- ✅ Real-time hand-landmark detection from the webcam
- ✅ Index-finger drawing; two-finger selection gesture (pauses drawing)
- ✅ Dark, futuristic whiteboard UI with a neon accent
- ✅ Color palette (White, Red, Green, Blue, Cyan, Yellow, Violet)
- ✅ Clear Canvas · Eraser · adjustable Stroke Width · Save Image (PNG)
- ✅ On-screen instruction + live status panel
- ✅ Smooth freehand strokes with rounded joins and a soft glow

---

## Troubleshooting

| Problem | Fix |
|---|---|
| Black canvas / "Cannot access the webcam" | Serve over `localhost` (not `file://`); grant camera permission; close other apps using the camera. |
| "MediaPipe failed to load" | Check internet; disable strict ad/script blockers for `cdn.jsdelivr.net`. |
| Jittery lines | Improve lighting; keep the hand 40–70 cm from the camera; raise `minTrackingConfidence`. |
| Wrong thumb detection | The web app auto-detects Left/Right hand; the Python demo assumes a right hand — mirror if needed. |
