"""
Air Canvas — Python / OpenCV + MediaPipe edition
=================================================
Draw in the air with your index finger.

    pip install opencv-python mediapipe numpy
    python air_canvas.py

Gestures
    - Index finger only          -> draw
    - Index + Middle finger up    -> selection mode (hover the top bar to pick color/tool)
    - Pinch (thumb + index)       -> pinch ON a shape to grab just that shape and move it
    - Any other pose              -> pen up

Note: each shape is a separate object, so the eraser removes whole shapes it touches.

Keyboard
    c clear | e eraser | b brush | s save PNG | + / - stroke size | q quit
"""

import time
import math
import numpy as np
import cv2
import mediapipe as mp

# ----------------------------------------------------------------------------- config
WIDTH, HEIGHT = 1080, 720          # window / canvas size
DWELL_SEC = 0.6                    # hover time to confirm a top-bar selection

COLORS = [                         # (name, BGR)  -- OpenCV uses BGR order
    ("White",  (255, 255, 255)),
    ("Red",    (94,  77,  255)),
    ("Green",  (127, 225, 56)),
    ("Blue",   (255, 139, 77)),
    ("Cyan",   (255, 225, 56)),
    ("Yellow", (77,  211, 255)),
    ("Violet", (255, 123, 169)),
]

# MediaPipe landmark indices
TIP    = {"thumb": 4, "index": 8, "middle": 12, "ring": 16, "pinky": 20}
PIP    = {"index": 6, "middle": 10, "ring": 14, "pinky": 18}

# ----------------------------------------------------------------------------- state
state = {
    "tool": "brush",               # 'brush' | 'eraser'
    "color": COLORS[0][1],
    "size": 6,
    "hover_id": None,
    "dwell_start": 0.0,
    # ---- object model: each shape is its own selectable/movable object ----
    "strokes": [],                 # committed: {points:[(x,y)], color, size, bbox}
    "current": None,               # the stroke being drawn right now
    # ---- pinch to select + move ONE object ----
    "moving": False,               # has a pinch been latched this gesture?
    "selected": None,              # index into strokes of the grabbed object
    "move_anchor": None,           # pinch point where the grab started
    "move_origin": None,           # copy of the grabbed object's points at grab time
    "flash": ("Raise your index finger to draw", 0.0),
}

# ----------------------------------------------------------------------------- top-bar layout
# Build clickable/hoverable rectangles across the top of the frame.
def build_toolbar():
    items = []
    x, y, h, gap = 10, 10, 44, 8
    for name, bgr in COLORS:                      # color swatches
        items.append({"id": "col:" + name, "type": "color", "value": bgr,
                      "label": "", "rect": (x, y, 44, h)})
        x += 44 + gap
    for label, tid, val in [("BRUSH", "tool", "brush"), ("ERASER", "tool", "eraser"),
                            ("CLEAR", "action", "clear"), ("SAVE", "action", "save")]:
        w = 92
        items.append({"id": f"{tid}:{val}", "type": tid, "value": val,
                      "label": label, "rect": (x, y, w, h)})
        x += w + gap
    return items

TOOLBAR = build_toolbar()

def in_rect(px, py, rect):
    x, y, w, h = rect
    return x <= px <= x + w and y <= py <= y + h

# ----------------------------------------------------------------------------- gesture helpers
def fingers_up(lm):
    """Return dict of which fingers are extended (assumes a right hand, mirrored view)."""
    up = {}
    for f in ("index", "middle", "ring", "pinky"):
        up[f] = lm[TIP[f]][1] < lm[PIP[f]][1]        # tip above PIP joint
    up["thumb"] = lm[TIP["thumb"]][0] < lm[3][0]     # mirrored frame -> thumb points left
    return up

def detect_pinch(lm):
    """Thumb tip ~touching index tip. Normalised by palm size so it is
    distance-invariant. Returns (is_pinch, midpoint)."""
    tx, ty = lm[TIP["thumb"]]
    ix, iy = lm[TIP["index"]]
    dist = math.hypot(tx - ix, ty - iy)
    palm = math.hypot(lm[0][0] - lm[5][0], lm[0][1] - lm[5][1]) or 1
    mid = ((tx + ix) // 2, (ty + iy) // 2)
    return dist / palm < 0.45, mid

def end_move():
    state["moving"] = False
    state["selected"] = None
    state["move_anchor"] = None
    state["move_origin"] = None

# ----------------------------------------------------------------------------- object model
def compute_bbox(points, size):
    xs = [p[0] for p in points]; ys = [p[1] for p in points]
    pad = size // 2 + 6
    return (min(xs) - pad, min(ys) - pad, max(xs) + pad, max(ys) + pad)

def paint_stroke(canvas, s):
    pts = s["points"]
    if len(pts) == 1:
        cv2.circle(canvas, pts[0], max(1, s["size"] // 2), s["color"], -1)
    else:
        cv2.polylines(canvas, [np.array(pts, dtype=np.int32)], False,
                      s["color"], s["size"], cv2.LINE_AA)

def render_artwork(canvas):
    """Repaint the whole canvas from the object list."""
    canvas[:] = 0
    for s in state["strokes"]:
        paint_stroke(canvas, s)
    if state["current"]:
        paint_stroke(canvas, state["current"])

def hit_test(px, py):
    """Topmost object whose bbox contains the point, else None."""
    for i in range(len(state["strokes"]) - 1, -1, -1):
        x0, y0, x1, y1 = state["strokes"][i]["bbox"]
        if x0 <= px <= x1 and y0 <= py <= y1:
            return i
    return None

def commit_stroke():
    if state["current"]:
        state["current"]["bbox"] = compute_bbox(state["current"]["points"], state["current"]["size"])
        state["strokes"].append(state["current"])
        state["current"] = None

# ----------------------------------------------------------------------------- actions
def set_tool(t):  state["tool"] = t
def set_color(c): state["color"] = c; state["tool"] = "brush"
def flash(msg):   state["flash"] = (msg, time.time())

def clear_canvas(canvas):
    state["strokes"].clear()
    state["current"] = None
    canvas[:] = 0
    flash("Canvas cleared")

def save_image(canvas):
    fname = f"air-canvas-{int(time.time())}.png"
    bg = np.full_like(canvas, (28, 15, 10))          # dark background so PNG isn't black-on-black
    out = np.where(canvas.any(axis=2, keepdims=True), canvas, bg)
    cv2.imwrite(fname, out)
    flash(f"Saved {fname}")

def trigger(item, canvas):
    if item["type"] == "color":  set_color(item["value"])
    elif item["type"] == "tool": set_tool(item["value"])
    elif item["value"] == "clear": clear_canvas(canvas)
    elif item["value"] == "save":  save_image(canvas)

# ----------------------------------------------------------------------------- selection dwell
def handle_hover(px, py, canvas):
    hit = next((it for it in TOOLBAR if in_rect(px, py, it["rect"])), None)
    if hit is None:
        state["hover_id"] = None
        return None
    if state["hover_id"] != hit["id"]:
        state["hover_id"] = hit["id"]
        state["dwell_start"] = time.time()
    elapsed = time.time() - state["dwell_start"]
    if elapsed >= DWELL_SEC:
        trigger(hit, canvas)
        state["dwell_start"] = time.time() + 0.4     # cool-down
    return (hit, min(1.0, elapsed / DWELL_SEC))

# ----------------------------------------------------------------------------- rendering
def draw_toolbar(frame, hover):
    hover_id = hover[0]["id"] if hover else None
    hover_pct = hover[1] if hover else 0.0
    for it in TOOLBAR:
        x, y, w, h = it["rect"]
        active = ((it["type"] == "color" and it["value"] == state["color"] and state["tool"] == "brush")
                  or (it["type"] == "tool" and it["value"] == state["tool"]))
        if it["type"] == "color":
            cv2.rectangle(frame, (x, y), (x + w, y + h), it["value"], -1)
        else:
            cv2.rectangle(frame, (x, y), (x + w, y + h), (48, 34, 20), -1)
            cv2.putText(frame, it["label"], (x + 8, y + 29),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.55, (235, 235, 235), 1, cv2.LINE_AA)
        border = (255, 225, 56) if (active or it["id"] == hover_id) else (90, 70, 40)
        cv2.rectangle(frame, (x, y), (x + w, y + h), border, 2)
        if it["id"] == hover_id:                     # dwell progress bar
            cv2.rectangle(frame, (x, y + h + 2), (x + int(w * hover_pct), y + h + 5),
                          (255, 225, 56), -1)

def draw_hud(frame):
    tool = "ERASER" if state["tool"] == "eraser" else "BRUSH"
    cv2.putText(frame, f"{tool}  size {state['size']}px", (12, HEIGHT - 44),
                cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 225, 56), 1, cv2.LINE_AA)
    cv2.putText(frame, "index=draw  two fingers=select  |  keys: c/e/b/s +/- q",
                (12, HEIGHT - 18), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (180, 180, 180), 1, cv2.LINE_AA)
    msg, t0 = state["flash"]
    if time.time() - t0 < 2.2:
        cv2.putText(frame, msg, (12, HEIGHT - 70),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.6, (120, 255, 160), 1, cv2.LINE_AA)

# ----------------------------------------------------------------------------- main loop
def main():
    cap = cv2.VideoCapture(0)
    cap.set(cv2.CAP_PROP_FRAME_WIDTH, WIDTH)
    cap.set(cv2.CAP_PROP_FRAME_HEIGHT, HEIGHT)

    mp_hands = mp.solutions.hands
    mp_draw = mp.solutions.drawing_utils
    hands = mp_hands.Hands(max_num_hands=1, model_complexity=1,
                           min_detection_confidence=0.7, min_tracking_confidence=0.6)

    canvas = np.zeros((HEIGHT, WIDTH, 3), dtype=np.uint8)   # persistent artwork

    while True:
        ok, frame = cap.read()
        if not ok:
            break
        frame = cv2.flip(frame, 1)                          # mirror for natural interaction
        frame = cv2.resize(frame, (WIDTH, HEIGHT))
        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        result = hands.process(rgb)

        # dim the live feed so the neon strokes pop (futuristic look)
        view = cv2.addWeighted(frame, 0.55, np.zeros_like(frame), 0, 0)
        hover = None

        if result.multi_hand_landmarks:
            hand = result.multi_hand_landmarks[0]
            mp_draw.draw_landmarks(view, hand, mp_hands.HAND_CONNECTIONS)
            lm = [(int(p.x * WIDTH), int(p.y * HEIGHT)) for p in hand.landmark]
            up = fingers_up(lm)
            tip = lm[TIP["index"]]

            draw_mode   = up["index"] and not up["middle"] and not up["ring"] and not up["pinky"]
            select_mode = up["index"] and up["middle"] and not up["ring"] and not up["pinky"]
            is_pinch, pmid = detect_pinch(lm)     # thumb + index -> grab & move

            if is_pinch:
                # first pinched frame: latch onto whatever object is under the pinch
                if not state["moving"]:
                    state["moving"] = True
                    state["selected"] = hit_test(pmid[0], pmid[1])
                    if state["selected"] is None:
                        flash("Nothing here - pinch on a shape to grab it")
                    else:
                        state["move_anchor"] = pmid
                        state["move_origin"] = list(state["strokes"][state["selected"]]["points"])
                        flash("Grabbed a shape - move it anywhere, release to drop")
                elif state["selected"] is not None:      # translate just that object
                    dx = pmid[0] - state["move_anchor"][0]
                    dy = pmid[1] - state["move_anchor"][1]
                    s = state["strokes"][state["selected"]]
                    s["points"] = [(x + dx, y + dy) for (x, y) in state["move_origin"]]
                    s["bbox"] = compute_bbox(s["points"], s["size"])
                state["hover_id"] = None
                cv2.circle(view, pmid, 14, (255, 123, 169), 2)               # violet grab cursor
                cv2.line(view, (pmid[0] - 22, pmid[1]), (pmid[0] + 22, pmid[1]), (255, 123, 169), 2)
                cv2.line(view, (pmid[0], pmid[1] - 22), (pmid[0], pmid[1] + 22), (255, 123, 169), 2)
            elif select_mode:
                end_move()
                commit_stroke()
                hover = handle_hover(tip[0], tip[1], canvas)
                cv2.circle(view, tip, 12, (255, 225, 56), 2)
            elif draw_mode:
                end_move()
                state["hover_id"] = None
                if state["tool"] == "eraser":            # eraser deletes whole objects
                    idx = hit_test(tip[0], tip[1])
                    if idx is not None:
                        state["strokes"].pop(idx)
                    cv2.circle(view, tip, max(6, state["size"]), (60, 60, 60), 2)
                else:                                    # brush accumulates a new object
                    if state["current"] is None:
                        state["current"] = {"points": [tip], "color": state["color"], "size": state["size"]}
                    else:
                        state["current"]["points"].append(tip)
                    cv2.circle(view, tip, max(6, state["size"]), state["color"], -1)
            else:
                end_move()
                commit_stroke()
                state["hover_id"] = None
        else:
            end_move()
            commit_stroke()
            state["hover_id"] = None

        # re-render the artwork from the object list, then composite it on the view
        render_artwork(canvas)
        mask = canvas.any(axis=2)
        view[mask] = canvas[mask]

        # outline the grabbed object so you can see what you picked up
        if state["selected"] is not None:
            x0, y0, x1, y1 = state["strokes"][state["selected"]]["bbox"]
            cv2.rectangle(view, (x0, y0), (x1, y1), (255, 123, 169), 2)

        draw_toolbar(view, hover)
        draw_hud(view)

        cv2.imshow("Air Canvas  (Python)", view)
        key = cv2.waitKey(1) & 0xFF
        if key == ord("q"):
            break
        elif key == ord("c"): clear_canvas(canvas)
        elif key == ord("e"): set_tool("eraser")
        elif key == ord("b"): set_tool("brush")
        elif key == ord("s"): save_image(canvas)
        elif key in (ord("+"), ord("=")): state["size"] = min(40, state["size"] + 2)
        elif key in (ord("-"), ord("_")): state["size"] = max(2, state["size"] - 2)

    cap.release()
    cv2.destroyAllWindows()


if __name__ == "__main__":
    main()
