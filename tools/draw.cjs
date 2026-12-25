'use strict';
// Use the player's own paint routine, with a video-pixel drawing surface.
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const fs = require('node:fs');
async function render() {
  const {paint} = await import('../public/drawing.js');
  const img = await loadImage(fs.readFileSync(process.argv[2]));
  const strokes = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  const { width: w, height: h } = img;
  const canvas = createCanvas(w, h);
  const c = canvas.getContext('2d');
  c.drawImage(img, 0, 0);
  for (const stroke of strokes) paint(c, stroke, w, h, 1);
  process.stdout.write(canvas.toBuffer('image/jpeg', 94));
}
render().catch(() => {process.exitCode = 1;});
