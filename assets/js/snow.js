// Desktop snow runs independently of the page's scroll and layout work.
let surface, ctx, width, height, frame;
const flakes = Array.from({ length: 32 }, (_, i) => {
  const n = i + 1;
  const size = n % 11 === 0 ? 3 : n % 9 === 0 ? 11 : n % 7 === 0 ? 10 :
    n % 4 === 0 ? 8 : n % 3 === 0 ? 4 : 6;
  const sprite = new OffscreenCanvas(40, 40);
  const brush = sprite.getContext("2d");
  const gold = n % 5 === 0;
  brush.fillStyle = gold ? "#fff4c7" : "rgba(255,255,255,.96)";
  brush.shadowColor = gold ? "rgba(255,225,145,.48)" : "rgba(255,255,255,.34)";
  brush.shadowBlur = gold ? 12 : 10;
  brush.beginPath();
  brush.arc(20, 20, size / 2, 0, Math.PI * 2);
  brush.fill();
  return { sprite, x: (i * 37 + 11) % 101 / 100, offset: i * 1370,
    duration: 11000 + i % 7 * 1900 };
});

function draw(time) {
  ctx.clearRect(0, 0, width, height);
  for (const flake of flakes) {
    const t = ((time + flake.offset) % flake.duration) / flake.duration;
    const drift = t < .48 ? -12 + 34 * t / .48 : 22 - 31 * (t - .48) / .52;
    const y = height * (t < .48 ? -.24 + .62 * t / .48 : .38 + .68 * (t - .48) / .52);
    if (y < -20 || y > height + 20) continue;
    ctx.globalAlpha = t < .08 ? .72 * t / .08 : .72 - .56 * (t - .08) / .92;
    ctx.drawImage(flake.sprite, width * flake.x + drift - 17, y - 17);
  }
  frame = requestAnimationFrame(draw);
}

self.onmessage = ({ data }) => {
  if (data.canvas) {
    surface = data.canvas;
    ctx = surface.getContext("2d");
    if (!ctx) throw new Error("Snow canvas unavailable");
  }
  if (frame != null) cancelAnimationFrame(frame);
  frame = null;
  if (data.hidden) return;
  width = data.width;
  height = data.height;
  // Bound the texture cost on high-DPI and ultrawide displays.
  const scale = Math.min(1, Math.sqrt(2073600 / (width * height)));
  surface.width = Math.max(1, Math.round(width * scale));
  surface.height = Math.max(1, Math.round(height * scale));
  ctx.setTransform(surface.width / width, 0, 0, surface.height / height, 0, 0);
  draw(performance.now());
  self.postMessage("ready");
};
