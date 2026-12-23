// Draws the icon files of the Microsoft Store package from public/icon.svg.
// Usage: node scripts/make-msix-assets.mjs <output folder>
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const out = process.argv[2];
if (!out) {
    console.error("Usage: node scripts/make-msix-assets.mjs <output folder>");
    process.exit(1);
}
mkdirSync(out, { recursive: true });
const svg = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "public", "icon.svg"));

/** The icon centred on a transparent canvas, taking up `share` of its height. */
async function draw(name, width, height, share) {
    const size = Math.max(1, Math.round(height * share));
    const icon = await sharp(svg, { density: Math.min(2400, (72 * size * 2) / 128 + 72) }).resize(size, size).png().toBuffer();
    await sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite([{ input: icon, left: Math.round((width - size) / 2), top: Math.round((height - size) / 2) }])
        .png()
        .toFile(join(out, name));
}

const SCALES = [100, 125, 150, 200, 400];
const TILES = [
    ["StoreLogo", 50, 50, 1],
    ["Square44x44Logo", 44, 44, 1],
    ["Square71x71Logo", 71, 71, 0.6],
    ["Square150x150Logo", 150, 150, 0.5],
    ["Square310x310Logo", 310, 310, 0.45],
    ["Wide310x150Logo", 310, 150, 0.5],
];
const jobs = [];
for (const [name, width, height, share] of TILES) {
    for (const scale of SCALES) jobs.push(draw(`${name}.scale-${scale}.png`, Math.round((width * scale) / 100), Math.round((height * scale) / 100), share));
}
// Taskbar, Start list and File Explorer: without the "unplated" ones Windows puts
// the icon on a coloured square.
for (const size of [16, 20, 24, 32, 40, 48, 64, 256]) {
    for (const form of ["", "_altform-unplated", "_altform-lightunplated"]) jobs.push(draw(`Square44x44Logo.targetsize-${size}${form}.png`, size, size, 1));
}
await Promise.all(jobs);
console.log(`${jobs.length} icon files in ${out}`);
