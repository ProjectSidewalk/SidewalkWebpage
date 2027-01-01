/**
 * The two ways a voted card's photo leaves the grid in rapid validation (#6242): it flies to the count of votes like
 * it, or pours into the vote button that was pressed. Both play over the next card, which is already in place and
 * takes votes, so neither makes the viewer wait. Every answer leaves the same way, so that none is more fun to give.
 */

/**
 * What of a voted card its way out needs, copied while the card is still on the page.
 * @typedef {object} OldPhoto
 * @property {HTMLImageElement} picture
 * @property {?HTMLElement} marker - Drawn by pourInto only.
 */

const FLY_MS = 430;

const LANDED_HEIGHT_PX = 58;

const POUR_MS = 420;

/** Longer than the pouring, for the button to bounce as the last of the photo goes in. */
const POUR_AND_BOUNCE_MS = 540;

/**
 * @param {string} className
 * @param {...Node} children
 * @returns {HTMLDivElement}
 */
function div(className, ...children) {
  const el = document.createElement('div');
  el.className = className;
  el.append(...children);
  return el;
}

/**
 * By the clock, since a hidden tab, or a card already voted off the page, may never report an animation's end.
 * @param {number} ms
 * @returns {Promise<void>}
 */
function wait(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Flies a small round copy of the photo to an element anywhere in the window.
 * @param {OldPhoto} old
 * @param {HTMLElement} holder - The image holder it flies from.
 * @param {HTMLElement} target
 * @returns {Promise<void>} Resolves when it lands.
 */
export async function flyTo({ picture }, holder, target) {
  const from = holder.getBoundingClientRect();
  const to = target.getBoundingClientRect();
  const dx = to.left + to.width / 2 - (from.left + from.width / 2);
  const dy = to.top + to.height / 2 - (from.top + from.height / 2);
  const landedScale = LANDED_HEIGHT_PX / from.height;

  picture.className = 'rapid-exit__picture';
  const photo = div('rapid-flyer__photo', picture);
  const flyer = div('rapid-flyer', photo);
  flyer.setAttribute('aria-hidden', 'true');
  Object.assign(flyer.style, {
    left: `${from.left}px`, top: `${from.top}px`, width: `${from.width}px`, height: `${from.height}px`,
  });
  document.body.append(flyer);

  picture.animate([
    { clipPath: `circle(${Math.hypot(from.width, from.height) / 2}px at 50% 50%)` },
    { clipPath: `circle(${from.height / 2}px at 50% 50%)`, offset: 0.3 },
    { clipPath: `circle(${from.height / 2}px at 50% 50%)` },
  ], { duration: FLY_MS, fill: 'both' });
  // Across and down on curves of their own, which is what bends the path.
  flyer.animate([{ transform: 'none' }, { transform: `translateX(${dx}px)` }], {
    duration: FLY_MS, easing: 'ease-in', fill: 'both',
  });
  photo.animate([
    { transform: 'none' },
    {
      transform: `translateY(${Math.min(dy * 0.1, 0) - 24}px) scale(${Math.max(landedScale, 0.42)})`, offset: 0.4,
    },
    { transform: `translateY(${dy}px) scale(${landedScale})` },
  ], { duration: FLY_MS, fill: 'both' });
  await wait(FLY_MS);
  flyer.remove();
}

/** @param {HTMLElement} el - What a photo has just landed on. */
export function bounce(el) {
  el.animate([
    { transform: 'none' }, { transform: 'scale(1.35) rotate(-4deg)' }, { transform: 'scale(.94)' },
    { transform: 'none' },
  ], { duration: 240, easing: 'ease' });
}

/**
 * Draws a photo filling a box, cropped as `object-fit: cover` crops it, with its marker.
 * @param {CanvasRenderingContext2D} g
 * @param {OldPhoto} old
 * @param {number} w
 * @param {number} h
 */
function drawPhoto(g, { picture, marker }, w, h) {
  const scale = Math.max(w / picture.naturalWidth, h / picture.naturalHeight);
  const [drawnW, drawnH] = [picture.naturalWidth * scale, picture.naturalHeight * scale];
  g.drawImage(picture, (w - drawnW) / 2, (h - drawnH) / 2, drawnW, drawnH);

  const icon = /** @type {?HTMLImageElement} */ (marker?.querySelector('.label-icon-gallery'));
  if (!icon?.complete || !icon.naturalWidth || marker.matches('.gallery-marker-wrapper--missing')) return;
  const at = (name) => Number(marker.style.getPropertyValue(name) || 0.5);
  const size = Math.min(22, Math.max(16, w * 0.044)); // gallery-card.css's --gallery-marker-size.
  g.drawImage(icon, at('--gallery-marker-x') * w - size / 2, at('--gallery-marker-y') * h - size / 2, size, size);
}

/**
 * @param {number} w
 * @param {number} h
 * @returns {{canvas: HTMLCanvasElement, g: CanvasRenderingContext2D, scale: number}} A canvas as sharp as the screen,
 *     drawn on in CSS pixels.
 */
function sharpCanvas(w, h) {
  const scale = window.devicePixelRatio || 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const g = canvas.getContext('2d');
  g.scale(scale, scale);
  return { canvas, g, scale };
}

/** Eases in and out. */
const smooth = (t) => t * t * (3 - 2 * t);

/**
 * Pours the photo into a button at its foot, as a Mac window goes into the Dock, and bounces the button.
 * @param {OldPhoto} old
 * @param {HTMLElement} holder - The image holder it plays over.
 * @param {HTMLElement} button - A vote button in that holder.
 * @returns {Promise<void>} Resolves when it is over.
 */
export async function pourInto(old, holder, button) {
  if (!old.picture.naturalWidth) return; // Still not decoded, so there is nothing to draw.
  const [w, h] = [holder.clientWidth, holder.clientHeight];
  const [box, into] = [holder.getBoundingClientRect(), button.getBoundingClientRect()];
  const left = into.left - box.left + into.width * 0.2;
  const right = into.right - box.left - into.width * 0.2;
  const mouth = into.top - box.top + into.height * 0.45;

  const photo = sharpCanvas(w, h);
  drawPhoto(photo.g, old, w, h);
  const film = sharpCanvas(w, h);
  film.canvas.className = 'rapid-exit__picture';
  const layer = div('rapid-exit', film.canvas);
  layer.setAttribute('aria-hidden', 'true');
  holder.append(layer);

  const draw = (t) => {
    const { g } = film;
    g.clearRect(0, 0, w, h);
    const pinch = smooth(Math.min(1, t / 0.45)); // The foot narrows to the button first,
    const slid = Math.max(0, (t - 0.22) / 0.78) ** 1.6 * h; // then the rest follows it down.
    const edges = (y) => {
      const narrow = pinch * smooth(Math.min(1, y / mouth));
      return [left * narrow, w + (right - w) * narrow];
    };
    const rows = [];
    for (let y = slid; y < mouth; y += 1) rows.push(y);
    if (rows.length < 2) return;

    g.save();
    // Cut out along the curve, since the rows alone would leave its edges stepped.
    g.beginPath();
    rows.forEach((y) => g.lineTo(edges(y)[0], y));
    [...rows].reverse().forEach((y) => g.lineTo(edges(y)[1], y));
    g.clip();
    for (const y of rows) {
      const [x0, x1] = edges(y);
      const row = Math.min(photo.canvas.height - photo.scale, (y - slid) * photo.scale);
      // A little over a pixel each way, so no seam shows between rows.
      g.drawImage(photo.canvas, 0, row, photo.canvas.width, photo.scale, x0 - 1, y, x1 - x0 + 2, 1.6);
    }
    g.restore();
  };
  const start = performance.now();
  const frame = (now) => {
    const t = Math.min(1, Math.max(0, (now - start) / POUR_MS));
    draw(t);
    if (t < 1 && layer.isConnected) requestAnimationFrame(frame);
  };
  frame(start);

  // Shown even when nothing else shows it: the pointer may be elsewhere, or the card may be the last.
  button.style.visibility = 'visible';
  button.animate([
    { opacity: 1, transform: 'none' }, { opacity: 1, transform: 'none', offset: 0.68 },
    { opacity: 1, transform: 'scale(1.1, 1.3)', offset: 0.84 }, { opacity: 1, transform: 'none' },
  ], { duration: POUR_AND_BOUNCE_MS, easing: 'ease' });
  await wait(POUR_AND_BOUNCE_MS);
  button.style.removeProperty('visibility');
  layer.remove();
}
