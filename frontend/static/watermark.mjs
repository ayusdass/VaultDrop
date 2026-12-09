export function watermarkDate(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

export function drawWatermark(context, width, height, recipient, date) {
  const text = `${recipient} · ${date} UTC`;
  // Scale with page width so marks remain legible when the canvas fits a phone.
  const fontSize = Math.max(15, Math.min(54, Math.round(width * 0.032 + Math.min(width, height) * 0.008)));
  const reach = Math.hypot(width, height) / 2 + fontSize;
  context.save();
  context.translate(width / 2, height / 2);
  context.rotate(-Math.PI / 6);
  context.font = `600 ${fontSize}px system-ui, sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.lineWidth = Math.max(1, fontSize / 12);
  context.strokeStyle = "rgba(255, 255, 255, 0.55)";
  context.fillStyle = "rgba(20, 28, 25, 0.32)";

  const maxWidth = Math.max(120, Math.min(width * 0.65, fontSize * 21));
  const columnWidth = Math.min(context.measureText(text).width, maxWidth) + fontSize * 3.75;
  const rowHeight = fontSize * 4.3;
  const lastColumn = Math.ceil(reach / columnWidth);
  const lastRow = Math.ceil(reach / rowHeight);
  for (let row = -lastRow; row <= lastRow; row += 1) {
    const shift = row % 2 ? columnWidth / 2 : 0;
    for (let column = -lastColumn; column <= lastColumn; column += 1) {
      const x = column * columnWidth + shift;
      const y = row * rowHeight;
      context.strokeText(text, x, y, maxWidth);
      context.fillText(text, x, y, maxWidth);
    }
  }
  context.restore();
}

export function viewerShortcut(event) {
  return Boolean(event.ctrlKey || event.metaKey) && ["s", "p"].includes(event.key.toLowerCase());
}
