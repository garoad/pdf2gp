const rhythmGlyphs = new Set(['œ', '˙', 'w', 'Û', 'X', 'o', 'y', '∑', 'Ó', 'Œ', '‰', '≈', '®']);

function barStrokes(staff, lines) {
  const tolerance = staff.spacing * 0.18;
  const xs = lines.filter(line => line.right - line.left <= tolerance
    && line.top >= staff.top - tolerance && line.bottom <= staff.bottom + tolerance
    && line.left >= staff.left - tolerance && line.left <= staff.right + tolerance)
    .map(line => line.left).sort((a, b) => a - b);
  return xs.filter((x, index) => index === 0 || x - xs[index - 1] > tolerance);
}

function repeatDots(staff, glyphs) {
  const step = staff.spacing;
  const dots = glyphs.filter(glyph => glyph.music && glyph.value === '.'
    && glyph.x >= staff.left && glyph.x <= staff.right);
  const lower = staff.bottom + step * 1.5;
  const upper = staff.bottom + step * 2.5;
  const topDots = dots.filter(dot => Math.abs(dot.y - upper) <= step * 0.24);
  return dots.filter(dot => Math.abs(dot.y - lower) <= step * 0.24
    && topDots.some(top => Math.abs(dot.x - top.x) <= step * 0.22));
}

export function repeatMarkers(system, boundaries, primitives) {
  const markers = boundaries.slice(1).map(() => ({ start: false, end: false }));
  const [staff] = system;
  if (!staff || markers.length === 0) return markers;
  const step = staff.spacing;
  const strokes = barStrokes(staff, primitives.lines);

  for (const dot of repeatDots(staff, primitives.glyphs)) {
    for (let index = 1; index < strokes.length; index++) {
      const left = strokes[index - 1];
      const right = strokes[index];
      const gap = right - left;
      if (gap < step * 0.38 || gap > step * 1.35) continue;

      const after = dot.x - right;
      const before = left - dot.x;
      const startsRepeat = after > step * 0.06 && after < step * 1.75;
      const endsRepeat = before > step * 0.06 && before < step * 1.75;
      if (!startsRepeat && !endsRepeat) continue;

      const boundary = boundaries.findIndex(x => Math.abs(x - left) <= step || Math.abs(x - right) <= step);
      if (startsRepeat && markers[boundary]) {
        markers[boundary].start = true;
      } else if (startsRepeat && boundary < 0 && left < boundaries[1] && left < staff.left + step * 18) {
        // The score parser may remove a repeat barline after the clef from its measure boundaries.
        const hasMusicBefore = primitives.glyphs.some(glyph => glyph.music && rhythmGlyphs.has(glyph.value)
          && glyph.x > staff.left + step && glyph.x < left - step
          && glyph.y >= staff.bottom - step * 3 && glyph.y <= staff.top + step * 3);
        if (!hasMusicBefore) markers[0].start = true;
      }
      if (endsRepeat && markers[boundary - 1]) markers[boundary - 1].end = true;
    }
  }
  return markers;
}
