/**
 * GRABIX Liquid Glass Optical Engine
 * Inspired by zakisheriff/Liquid-Glass:
 * 1. Generates a smooth rounded-bevel Snell's-law refraction map on canvas
 *    and wires it into an SVG <feDisplacementMap> with subtle chromatic split.
 * 2. Tracks pointer position over glass surfaces for dynamic specular sheen.
 * 3. Drives the sliding glass pill indicator inside .glass-segmented controls.
 */

function generateBevelDisplacementMap(width = 256, height = 256, bevel = 28) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const img = ctx.createImageData(width, height);
  const data = img.data;
  const r = Math.min(width, height) * 0.24; // rounded corner radius

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // Signed distance to rounded rectangle interior
      const cx = width / 2;
      const cy = height / 2;
      const qx = Math.abs(x - cx) - (cx - r);
      const qy = Math.abs(y - cy) - (cy - r);
      const outsideDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
      const insideDist = Math.min(Math.max(qx, qy), 0);
      const sdf = outsideDist + insideDist - r; // negative inside

      const distFromEdge = -sdf;
      let nx = 0;
      let ny = 0;

      if (distFromEdge >= 0 && distFromEdge < bevel) {
        // Compute inward normal gradient
        const eps = 1.5;
        const sampleSdf = (px, py) => {
          const sx = Math.abs(px - cx) - (cx - r);
          const sy = Math.abs(py - cy) - (cy - r);
          return Math.hypot(Math.max(sx, 0), Math.max(sy, 0)) + Math.min(Math.max(sx, sy), 0) - r;
        };
        const gx = sampleSdf(x + eps, y) - sampleSdf(x - eps, y);
        const gy = sampleSdf(x, y + eps) - sampleSdf(x, y - eps);
        const len = Math.hypot(gx, gy) || 1;

        // Convex lens profile (Snell's law approximation: strongest bend near rim)
        const t = 1 - distFromEdge / bevel;
        const strength = Math.sin(t * Math.PI * 0.5) * Math.pow(t, 0.7);
        nx = (gx / len) * strength;
        ny = (gy / len) * strength;
      }

      const idx = (y * width + x) * 4;
      data[idx] = Math.round(128 + nx * 127);     // R = X displacement
      data[idx + 1] = Math.round(128 + ny * 127); // G = Y displacement
      data[idx + 2] = 128;
      data[idx + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL('image/png');
}

export function injectLiquidGlassFilters() {
  if (!document.getElementById('grabix-liquid-glass-svg')) {
    const mapUrl = generateBevelDisplacementMap(220, 160, 26);

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.id = 'grabix-liquid-glass-svg';
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.setAttribute('aria-hidden', 'true');
    svg.style.position = 'fixed';
    svg.style.pointerEvents = 'none';

    if (mapUrl) {
      svg.innerHTML = `
        <defs>
          <filter id="liquid-glass-refract" x="-8%" y="-8%" width="116%" height="116%" color-interpolation-filters="sRGB">
            <feImage href="${mapUrl}" result="dispMap" preserveAspectRatio="none" />
            <feDisplacementMap in="SourceGraphic" in2="dispMap" scale="18" xChannelSelector="R" yChannelSelector="G" result="dispR" />
            <feColorMatrix in="dispR" type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="red" />

            <feDisplacementMap in="SourceGraphic" in2="dispMap" scale="15" xChannelSelector="R" yChannelSelector="G" result="dispG" />
            <feColorMatrix in="dispG" type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="green" />

            <feDisplacementMap in="SourceGraphic" in2="dispMap" scale="12" xChannelSelector="R" yChannelSelector="G" result="dispB" />
            <feColorMatrix in="dispB" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="blue" />

            <feBlend in="red" in2="green" mode="screen" result="rg" />
            <feBlend in="rg" in2="blue" mode="screen" />
          </filter>

          <filter id="liquid-glass-pill" x="-10%" y="-10%" width="120%" height="120%" color-interpolation-filters="sRGB">
            <feImage href="${mapUrl}" result="dispMap" preserveAspectRatio="none" />
            <feDisplacementMap in="SourceGraphic" in2="dispMap" scale="12" xChannelSelector="R" yChannelSelector="G" />
          </filter>
        </defs>
      `;
    }
    document.body.prepend(svg);
  }

  // Interactive cursor-tracking specular spotlight across glass surfaces
  if (!window.__grabixPointerBound) {
    window.__grabixPointerBound = true;
    document.addEventListener('pointermove', (e) => {
      const target = e.target.closest?.('.glass-card, .glass-surface, .glass-btn');
      if (!target) return;
      const rect = target.getBoundingClientRect();
      const x = ((e.clientX - rect.left) / Math.max(rect.width, 1)) * 100;
      const y = ((e.clientY - rect.top) / Math.max(rect.height, 1)) * 100;
      target.style.setProperty('--mx', `${x.toFixed(1)}%`);
      target.style.setProperty('--my', `${y.toFixed(1)}%`);
    }, { passive: true });
  }

  initSegmentedIndicators();
}

/**
 * Adds a smooth sliding liquid-glass pill indicator behind the active button
 * in every .glass-segmented bar.
 */
export function initSegmentedIndicators() {
  document.querySelectorAll('.glass-segmented').forEach((group) => {
    if (group.dataset.liquidInit === '1') return;
    group.dataset.liquidInit = '1';

    const pill = document.createElement('span');
    pill.className = 'segmented-pill';
    pill.setAttribute('aria-hidden', 'true');
    group.prepend(pill);

    const moveToActive = () => {
      const active = group.querySelector('button.active');
      if (!active) return;
      pill.style.width = `${active.offsetWidth}px`;
      pill.style.transform = `translateX(${active.offsetLeft - 3}px)`;
    };

    requestAnimationFrame(moveToActive);
    group.addEventListener('click', () => requestAnimationFrame(moveToActive));
    window.addEventListener('resize', moveToActive);
  });
}
