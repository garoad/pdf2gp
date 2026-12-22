import { OPS, Util } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { repeatMarkers } from './pdf-repeats.mjs';

// Maestro exposes the same glyphs through a text encoding or its private-use font map.
const privateGlyphs = new Map([
  [0x23, '#'], [0x26, '&'], [0x2e, '.'], [0x3f, '?'], [0x4a, 'J'],
  [0x62, 'b'], [0x63, 'c'], [0x6a, 'j'], [0x6e, 'n'], [0x77, 'w'],
  [0x8b, 'ã'], [0xa3, '£'], [0xb7, '∑'], [0xce, 'Œ'], [0xcf, 'œ'],
  [0xab, '«'], [0xbf, '¿'], [0xd3, 'Ó'], [0xd4, 'Ô'], [0xdb, 'Û'], [0xe3, 'ã'], [0xe4, '‰'], [0xee, 'Ó'], [0xf3, 'Û'],
  [0xfa, '˙'], [0x2b, '+'], [0x58, 'X'], [0x6f, 'o'], [0x79, 'y'],
]);
const restDurations = new Map([['∑', 1], ['Ó', 2], ['Œ', 4], ['‰', 8], ['≈', 16], ['®', 32]]);
const noteGlyphs = new Set(['œ', '˙', 'w', 'Û', '¿', 'X', 'o', 'y']);
const staggeredNoteheads = new Set(['œ', '˙', 'w']);
const flagGlyphs = new Set(['J', 'j', 'K', 'k']);
const clefGlyphs = new Map([['&', 'treble'], ['?', 'bass'], ['ã', 'percussion']]);
const identity = [1, 0, 0, 1, 0, 0];
const guitarTuning = [64, 59, 55, 50, 45, 40];
const bassTuning = [43, 38, 33, 28];
const degrees = [0, 2, 4, 5, 7, 9, 11];
const sharpOrder = [3, 0, 4, 1, 5, 2, 6];
const flatOrder = [6, 2, 5, 1, 4, 0, 3];
const durationValues = [1, 2, 4, 8, 16, 32, 64];
const percussionRhythms = durationValues.flatMap((duration) => [0, 1, 2].map((dots) => ({ duration, dots })));
const instrumentRole = (program) => {
  if (program === 'drums') return 'percussion';
  if (program >= 32 && program <= 39) return 'bass';
  if (program >= 24 && program <= 31) return 'guitar';
  if (program >= 52 && program <= 54) return 'vocal';
  return 'keyboard';
};

const point = (matrix, x, y) => [matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5]];
const midpoint = (a, b) => (a + b) / 2;
const positiveMod = (value, divisor) => ((value % divisor) + divisor) % divisor;
const close = (a, b, tolerance) => Math.abs(a - b) <= tolerance;

function bounds(points) {
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return { left: Math.min(...xs), right: Math.max(...xs), bottom: Math.min(...ys), top: Math.max(...ys) };
}

function readPath(path, matrix, groups, fill) {
  let previous;
  let start;
  let points = [];
  let straight = true;
  function finish() {
    if (fill && straight && points.length >= 4) groups.fills.push({ ...bounds(points), points });
    points = [];
    straight = true;
  }
  for (let i = 0; i < path.length;) {
    const command = path[i++];
    if (command === 0) {
      finish();
      previous = start = point(matrix, path[i++], path[i++]);
      points.push(previous);
    } else if (command === 1) {
      const current = point(matrix, path[i++], path[i++]);
      if (!fill && previous) groups.lines.push({ ...bounds([previous, current]), points: [previous, current] });
      previous = current;
      points.push(current);
    } else if (command === 4) {
      if (!fill && previous && start) groups.lines.push({ ...bounds([previous, start]), points: [previous, start] });
      finish();
      previous = start;
    } else if (command === 2 || command === 3) {
      const controls = [point(matrix, path[i++], path[i++])];
      if (command === 2) controls.push(point(matrix, path[i++], path[i++]));
      const current = point(matrix, path[i++], path[i++]);
      if (previous && Math.abs(previous[0] - current[0]) > 2) {
        const curve = [previous, ...controls, current];
        groups.curves.push({ ...bounds(curve), ends: [previous, current] });
      }
      previous = current;
      straight = false;
    } else {
      return;
    }
  }
  finish();
}

async function pagePrimitives(page) {
  const [operatorList, textContent] = await Promise.all([
    page.getOperatorList(),
    page.getTextContent({ disableNormalization: true }),
  ]);
  const stack = [];
  const groups = { glyphs: [], lines: [], fills: [], curves: [], words: textContent.items.filter((item) => item.str?.trim()) };
  const fonts = new Map();
  let state = { matrix: identity, font: '', fontSize: 1, fontUnit: 0.001, charSpacing: 0, wordSpacing: 0, scale: 1, rise: 0, leading: 0 };
  let textMatrix = identity;
  let x = 0, y = 0, lineX = 0, lineY = 0;

  function moveText(dx, dy) {
    x = lineX += dx;
    y = lineY += dy;
  }

  for (let index = 0; index < operatorList.fnArray.length; index++) {
    const op = operatorList.fnArray[index];
    const args = operatorList.argsArray[index];
    switch (op) {
      case OPS.save:
        stack.push({ ...state });
        break;
      case OPS.restore:
        state = stack.pop() ?? state;
        break;
      case OPS.transform:
        state.matrix = Util.transform(state.matrix, args);
        break;
      case OPS.paintFormXObjectBegin:
        stack.push({ ...state });
        if (args[0]?.length === 6) state.matrix = Util.transform(state.matrix, args[0]);
        break;
      case OPS.paintFormXObjectEnd:
        state = stack.pop() ?? state;
        break;
      case OPS.constructPath:
        if (args[1]?.[0]?.length) readPath(args[1][0], state.matrix, groups, args[0] !== OPS.stroke && args[0] !== OPS.closeStroke);
        break;
      case OPS.beginText:
        textMatrix = identity;
        x = y = lineX = lineY = 0;
        break;
      case OPS.setTextMatrix:
        textMatrix = args[0];
        x = y = lineX = lineY = 0;
        break;
      case OPS.moveText:
        moveText(...args);
        break;
      case OPS.setLeadingMoveText:
        state.leading = args[1];
        moveText(...args);
        break;
      case OPS.setLeading:
        state.leading = -args[0];
        break;
      case OPS.nextLine:
        moveText(0, state.leading);
        break;
      case OPS.setFont: {
        state.font = args[0];
        state.fontSize = Math.abs(args[1]);
        if (!fonts.has(state.font)) fonts.set(state.font, page.commonObjs.get(state.font));
        state.fontUnit = fonts.get(state.font)?.fontMatrix?.[0] ?? 0.001;
        break;
      }
      case OPS.setCharSpacing:
        state.charSpacing = args[0];
        break;
      case OPS.setWordSpacing:
        state.wordSpacing = args[0];
        break;
      case OPS.setHScale:
        state.scale = args[0] / 100;
        break;
      case OPS.setTextRise:
        state.rise = args[0];
        break;
      case OPS.showText: {
        const matrix = Util.transform(state.matrix, textMatrix);
        const size = Math.hypot(matrix[2], matrix[3]) * state.fontSize;
        let advance = 0;
        for (const glyph of args[0]) {
          if (typeof glyph === 'number') {
            advance -= glyph * state.fontSize / 1000;
            continue;
          }
          const width = glyph.width * state.fontSize * state.fontUnit;
          if (glyph.unicode?.trim()) {
            const [gx, gy] = point(matrix, x + advance * state.scale, y + state.rise);
            groups.glyphs.push({
              font: state.font, raw: glyph.unicode, x: gx, y: gy, size,
              width: Math.abs(width * state.scale * matrix[0]),
            });
          }
          advance += width + state.charSpacing + (glyph.isSpace ? state.wordSpacing : 0);
        }
        x += advance * state.scale;
        break;
      }
    }
  }

  const musicFonts = new Set();
  for (const glyph of groups.glyphs) {
    const font = fonts.get(glyph.font)?.name ?? '';
    const code = glyph.raw.codePointAt(0);
    if (/Maestro/.test(font) || (/CIDFont/.test(font) && (code === 0xf026 || code === 0xf0cf))) {
      musicFonts.add(glyph.font);
    }
  }
  for (const glyph of groups.glyphs) {
    glyph.music = musicFonts.has(glyph.font);
    glyph.percussionFont = /MaestroPercussion/.test(fonts.get(glyph.font)?.name ?? '');
    const code = glyph.raw.codePointAt(0);
    glyph.value = glyph.music && code >= 0xf000 && code <= 0xf0ff ? privateGlyphs.get(code - 0xf000)
      : glyph.music && glyph.raw === '’' ? 'Û' : glyph.raw;
  }
  const viewport = page.getViewport({ scale: 1 });
  return { ...groups, width: viewport.width, height: viewport.height, musicFonts };
}

function findStaves(primitives) {
  const rows = [];
  const candidates = primitives.lines
    .filter((line) => line.right - line.left > primitives.width * 0.2 && line.top - line.bottom < 0.35)
    .sort((a, b) => b.top - a.top);
  for (const line of candidates) {
    const found = rows.find((row) => close(row.y, line.top, 0.55) && close(row.left, line.left, 2) && close(row.right, line.right, 2));
    if (found) {
      found.sum += line.top;
      found.count++;
      found.y = found.sum / found.count;
    } else {
      rows.push({ y: line.top, left: line.left, right: line.right, sum: line.top, count: 1 });
    }
  }
  const staves = [];
  for (let index = 0; index < rows.length;) {
    const row = rows[index];
    const spacing = row.y - (rows[index + 1]?.y ?? Infinity);
    let count = 1;
    if (spacing >= 2.3 && spacing <= 9) {
      while (count < 6 && index + count < rows.length
        && close(row.y - rows[index + count].y, spacing * count, count * 0.22 + 0.25)
        && close(row.left, rows[index + count].left, 2)
        && close(row.right, rows[index + count].right, 2)) count++;
    }
    if (count < 4) {
      index++;
      continue;
    }
    const bottom = rows[index + count - 1].y;
    const staff = { left: row.left, right: row.right, top: row.y, bottom, spacing: (row.y - bottom) / (count - 1) };
    const leadingGlyphs = primitives.glyphs.filter((glyph) => glyph.x >= staff.left - 2 && glyph.x <= staff.left + 28
      && glyph.y >= staff.bottom - staff.spacing * 0.5 && glyph.y <= staff.top + staff.spacing * 0.5);
    const clef = leadingGlyphs.find((glyph) => glyph.music && clefGlyphs.has(glyph.value));
    staff.clef = clefGlyphs.get(clef?.value);
    staff.clefGlyph = clef;
    staff.tab = count !== 5 || (!staff.clef && leadingGlyphs.some((glyph) => glyph.value === 'T'));
    staff.stringCount = count;
    staves.push(staff);
    index += count;
  }
  return staves;
}

function verticalLines(primitives) {
  const lines = primitives.lines
    .filter((line) => line.right - line.left < 0.3 && line.top - line.bottom > 3)
    .sort((a, b) => a.left - b.left);
  const vertical = [];
  for (const line of lines) {
    const last = vertical.findLast((candidate) => close(candidate.x, line.left, 0.85)
      && close(candidate.bottom, line.bottom, 0.65) && close(candidate.top, line.top, 0.65));
    if (last) {
      last.x = (last.x * last.count + line.left) / ++last.count;
    } else {
      vertical.push({ x: line.left, top: line.top, bottom: line.bottom, count: 1 });
    }
  }
  return vertical;
}

function strokeBeams(lines) {
  const byGeometry = new Map();
  for (const line of lines) {
    if (line.right - line.left < 3 || line.right - line.left > 125 || line.top - line.bottom > 14) continue;
    const [start, end] = line.points[0][0] <= line.points[1][0] ? line.points : line.points.toReversed();
    const key = [start[0], end[0], end[1] - start[1]].map((value) => Math.round(value * 24)).join('/');
    if (!byGeometry.has(key)) byGeometry.set(key, []);
    byGeometry.get(key).push({ start, end });
  }
  const beams = [];
  for (const group of byGeometry.values()) {
    if (group.length < 8) continue;
    group.sort((a, b) => a.start[1] - b.start[1]);
    let first = group[0];
    let last = first;
    function add() {
      if (last.start[1] - first.start[1] < 0.84) return;
      const points = [first.start, first.end, last.end, last.start];
      beams.push({ ...bounds(points), points });
    }
    for (const line of group) {
      if (line.start[1] - last.start[1] > 0.28) {
        add();
        first = line;
      }
      last = line;
    }
    add();
  }
  return beams;
}

function findSystems(staves, vertical) {
  const systems = [];
  for (const staff of staves) {
    const previous = systems.at(-1)?.at(-1);
    const joined = previous && !(previous.clef === 'percussion' && staff.clef === 'percussion')
      && vertical.some((line) => close(line.x, staff.left, 2)
      && line.top >= previous.top - previous.spacing && line.bottom <= staff.bottom + staff.spacing);
    if (joined) systems.at(-1).push(staff);
    else systems.push([staff]);
  }
  for (const system of systems) {
    const first = system[0];
    const barStaff = system.find((staff) => staff.tab) ?? first;
    const isBar = (line) => system.some((staff) => close(line.top, staff.top, 0.47))
      && system.some((staff) => close(line.bottom, staff.bottom, 0.47))
      && line.top >= barStaff.top - 0.55 && line.bottom <= barStaff.bottom + 0.55;
    const candidates = vertical.filter((line) => line.x > barStaff.left + 12 && line.x < barStaff.right + 3 && isBar(line)
      && !vertical.some((near) => near.x < line.x && line.x - near.x < 4 && isBar(near)));
    const boundaries = [first.left];
    for (const line of candidates) {
      if (line.x - boundaries.at(-1) > 4) boundaries.push(line.x);
    }
    if (boundaries.length > 2 && first.right - boundaries.at(-1) < first.spacing
      && boundaries.at(-1) - boundaries.at(-2) < first.spacing * 1.28) boundaries.splice(-2, 1);
    if (first.right - boundaries.at(-1) > 8) boundaries.push(first.right);
    system.barlines = boundaries;
  }
  return systems;
}

function printedMeasure(system, words) {
  const staff = system[0];
  const word = words.find(({ str, transform }) => /^\d{1,3}$/.test(str.trim())
    && transform[4] >= staff.left - 1 && transform[4] <= staff.left + 10
    && transform[5] >= staff.top + staff.spacing * 1.2 && transform[5] <= staff.top + staff.spacing * 2.5);
  return word ? Number(word.str) : null;
}

function multiMeasureRest(staff, left, right, primitives, beams) {
  const label = primitives.glyphs.find((glyph) => glyph.music && /^[2-9]$/.test(glyph.value)
    && glyph.x > left + (right - left) * 0.2 && glyph.x < right - (right - left) * 0.14
    && glyph.y > staff.top + staff.spacing * 0.7 && glyph.y < staff.top + staff.spacing * 2.25);
  if (!label) return 1;
  const center = midpoint(staff.top, staff.bottom);
  const matching = beams.some((beam) => beam.left > left + 1 && beam.right < right - 1
    && beam.right - beam.left >= (right - left) * 0.18
    && close(label.x + label.width / 2, midpoint(beam.left, beam.right), staff.spacing * 2)
    && close(center, midpoint(beam.top, beam.bottom), staff.spacing));
  return matching ? Number(label.value) : 1;
}

function removeExtraBoundaries(boundaries, count) {
  const result = [...boundaries];
  while (result.length > count + 1) {
    let boundary = 1;
    let shortest = Infinity;
    for (let index = 1; index < result.length - 1; index++) {
      const distance = Math.min(result[index] - result[index - 1], result[index + 1] - result[index]);
      if (distance < shortest) {
        shortest = distance;
        boundary = index;
      }
    }
    result.splice(boundary, 1);
  }
  return result;
}

function staffSymbols(staff, system, glyphs) {
  const above = system[system.indexOf(staff) - 1];
  const below = system[system.indexOf(staff) + 1];
  const lower = Math.max(staff.bottom - staff.spacing * 4,
    below ? midpoint(staff.bottom, below.top) - (below.tab ? staff.spacing * 0.22 : 0) : -Infinity);
  const upper = Math.min(staff.top + staff.spacing * 4, above ? midpoint(staff.top, above.bottom) : Infinity);
  const normalSize = staff.clefGlyph?.size ?? staff.spacing * 4.15;
  return glyphs.filter((glyph) => glyph.music && glyph.x >= staff.left - 1 && glyph.x < staff.right + 1
    && glyph.y >= lower && glyph.y < upper && glyph.size >= staff.spacing * 1.5 && glyph.size <= staff.spacing * 5.25)
    .flatMap((glyph) => {
      const graceSize = below?.tab && glyph.size < normalSize * 0.79;
      if (graceSize && (glyph.value === 'œ' || flagGlyphs.has(glyph.value))) return [{ ...glyph, graceSize: true }];
      return glyph.size >= staff.spacing * 2.7 ? [glyph] : [];
    });
}

function insideBar(glyph, left, right) {
  const x = noteGlyphs.has(glyph.value) ? glyph.x + glyph.width / 2 : glyph.x;
  return x > left + 1 && x < right - 0.45;
}

function readTabEndRests(tab, symbols, primitives, left, right) {
  if (!tab) return [];
  const timed = symbols.filter((glyph) => noteGlyphs.has(glyph.value) || restDurations.has(glyph.value));
  if (!timed.some((glyph) => noteGlyphs.has(glyph.value))) return [];
  const last = Math.max(...timed.map((glyph) => glyph.x));
  return primitives.glyphs.filter((glyph) => glyph.music && restDurations.has(glyph.value) && glyph.value !== '∑'
    && glyph.y >= tab.bottom - tab.spacing * 0.5 && glyph.y <= tab.top
    && glyph.x > last + tab.spacing * 0.9 && insideBar(glyph, left, right));
}

function shapeAtX(shape, x) {
  const edges = [];
  for (let index = 0; index < shape.points.length; index++) {
    const [a, b] = shape.points[index];
    const [c, d] = shape.points[(index + 1) % shape.points.length];
    if (Math.abs(a - c) < 0.3 || x < Math.min(a, c) - 1 || x > Math.max(a, c) + 1) continue;
    edges.push(b + (x - a) * (d - b) / (c - a));
  }
  if (edges.length < 2) return null;
  return midpoint(Math.min(...edges), Math.max(...edges));
}

function noteRhythm(glyph, flags, vertical, beams, step) {
  if (glyph.value === 'w') return { duration: 1 };
  const stem = vertical.map((line) => {
    const length = line.top - line.bottom;
    if (length < step * 1.55 || length > step * 11) return null;
    const fromLeft = Math.abs(line.x - glyph.x);
    const fromRight = Math.abs(line.x - (glyph.x + glyph.width * 0.94));
    const up = fromRight < fromLeft;
    const distanceX = Math.min(fromLeft, fromRight);
    const distanceY = Math.abs(glyph.y - (up ? line.bottom : line.top));
    const limit = Math.max(1.2, step * 0.55);
    const headMargin = glyph.value === '¿' ? step * 1.12 : glyph.value === 'Û' ? step * 0.94 : step * 0.6;
    if (distanceX > limit || glyph.y < line.bottom - headMargin || glyph.y > line.top + headMargin
      || (up && line.top < glyph.y + step * 0.7) || (!up && line.bottom > glyph.y - step * 0.7)) return null;
    return { up, x: line.x, end: up ? line.top : line.bottom, cost: distanceX * 2 + distanceY };
  }).filter(Boolean).sort((a, b) => a.cost - b.cost)[0];

  if (glyph.value === '˙') return { duration: 2, up: stem?.up, x: stem?.x };
  if (!stem) return { duration: 4 };
  const hits = [];
  for (const beam of beams) {
    if (stem.x < beam.left - 1 || stem.x > beam.right + 1 || beam.right - beam.left < 2
      || beam.right - beam.left > 130 || beam.top - beam.bottom > step * 4.25) continue;
    const y = shapeAtX(beam, stem.x);
    if (y === null || Math.abs(y - stem.end) > step * 2.13
      || (stem.up && y < glyph.y + step * 1.25) || (!stem.up && y > glyph.y - step * 1.25)) continue;
    if (!hits.some((hit) => close(hit.y, y, step * 0.29))) hits.push({ beam, y });
  }
  hits.sort((a, b) => Math.abs(a.y - stem.end) - Math.abs(b.y - stem.end));
  const primary = hits[0];
  // Beams belonging to the paired TAB can overlap a low standard-notation stem.
  const beamCount = primary ? hits.filter(({ beam }) => beam.left >= primary.beam.left - step * 0.31
    && beam.right <= primary.beam.right + step * 0.31).length : 0;

  const flag = flags.find((other) => {
    if (Math.abs(other.x - stem.x) >= step * 0.45 || other.graceSize !== glyph.graceSize) return false;
    if (Math.abs(other.y - stem.end) < step * 0.9) return true;
    const expected = stem.end + (stem.up ? -1 : 1) * other.size * 0.26;
    return stem.up === (other.value === other.value.toLowerCase()) && Math.abs(other.y - expected) < step * 0.55;
  });
  const tails = beamCount || (flag ? (['K', 'k'].includes(flag.value) ? 2 : 1) : 0);
  return { duration: 4 * 2 ** Math.min(tails, 4), up: stem.up, x: stem.x };
}

function diatonicIndex(symbol, staff) {
  const bottomDegree = staff.clef === 'bass' ? 18 : 30;
  return bottomDegree + Math.round((symbol.y - staff.bottom) * 2 / staff.spacing);
}

function drumPitch(symbol, staff) {
  const position = Math.round((symbol.y - staff.bottom) * 2 / staff.spacing);
  if (['y', 'X', 'o'].includes(symbol.value)) {
    if (position >= 10) return 49;
    if (position >= 8) return symbol.value === 'o' ? 46 : 42;
    if (position >= 6) return 51;
    return position < 2 ? 44 : 37;
  }
  return position <= 1 ? 36 : position <= 5 ? 38 : position <= 7 ? 47 : 50;
}

function openStringTunings(staff, role) {
  if (staff.stringCount === 4) return bassTuning;
  if (staff.stringCount === 5) return [...bassTuning, 23];
  if (role === 'bass') return [48, ...bassTuning, 23];
  return guitarTuning;
}

function tabFrets(staff, primitives) {
  if (!staff) return [];
  const digits = primitives.glyphs.filter(({ x, y, raw, value, size, music }) => x >= staff.left + 12 && x < staff.right + 1
    && y >= staff.bottom - staff.spacing * 0.65 && y <= staff.top + staff.spacing * 0.45
    && (music ? value === '¿' && size >= staff.spacing * 2.2 && size <= staff.spacing * 4.8
      : /^\d$/.test(raw) && size >= staff.spacing * 0.45 && size <= staff.spacing * 1.95))
    .map((glyph) => {
      const dead = glyph.music;
      const position = (staff.top - glyph.y - (dead ? 0 : glyph.size * 0.22)) / staff.spacing;
      return { ...glyph, dead, string: Math.round(position) + 1, error: Math.abs(position - Math.round(position)) };
    })
    .filter((glyph) => glyph.string > 0 && glyph.string <= staff.stringCount && glyph.error < 0.36)
    .sort((a, b) => a.string - b.string || a.x - b.x);
  const frets = [];
  for (const digit of digits) {
    const last = frets.at(-1);
    if (!digit.dead && last?.string === digit.string && !last.dead && last.raw.length === 1 && close(digit.size, last.size, last.size * 0.07)
      && close(digit.x, last.x + last.width, 0.75)) {
      last.raw += digit.raw;
      last.width = digit.x + digit.width - last.x;
    } else {
      frets.push({ ...digit });
    }
  }
  return frets.filter((fret) => fret.dead || Number(fret.raw) <= 30).map((fret) => ({
    x: fret.x + fret.width / 2, y: fret.y, width: fret.width, string: fret.string, fret: fret.dead ? 0 : Number(fret.raw),
    ...(fret.dead ? { dead: true } : {}),
  }));
}

function tabTechniques(staff, frets, primitives) {
  if (!staff || !frets.length) return;
  const step = staff.spacing;
  const marks = primitives.words.filter((word) => /^(?:[HP]|s(?:\s*&\s*s)*|sl\.?|slide)$/i.test(word.str.trim())
    && word.transform[4] >= staff.left && word.transform[4] < staff.right
    && word.transform[5] >= staff.bottom - step * 0.8 && word.transform[5] < staff.top + step * 3.55)
    .map((word) => {
      const kind = word.str.trim().toUpperCase();
      const left = word.transform[4];
      return { kind, left, right: left + word.width };
    });
  for (const [index, source] of frets.entries()) {
    const target = frets[index + 1];
    if (source.string !== target?.string || source.dead || target.dead || source.fret === target.fret
      || target.x - source.x < step * 0.38 || target.x - source.x > step * 9) continue;
    if (frets.some((fret) => fret.x > source.x + step * 0.43 && fret.x < target.x - step * 0.43)) continue;

    const center = midpoint(source.x, target.x);
    const kind = marks.find(({ kind, left, right }) => kind.includes('&')
      ? center >= left && center <= right && target.x - source.x <= step * 2.5
      : close(midpoint(left, right), center, Math.max(step * 0.63, (target.x - source.x) * 0.35)))?.kind;
    const straight = primitives.lines.some(({ points }) => {
      const [[leftX, leftY], [rightX, rightY]] = points[0][0] <= points[1][0] ? points : points.toReversed();
      if (rightX - leftX < step * 0.38 || rightY === leftY) return false;
      const rise = rightY - leftY;
      return close(leftX, source.x, source.width / 2 + step * 0.6)
        && close(rightX, target.x, target.width / 2 + step * 0.6)
        && close(leftY, source.y + step * 0.21, step * 0.58)
        && close(rightY, target.y + step * 0.21, step * 0.58)
        && Math.abs(rise) >= step * 0.13 && Math.sign(rise) === Math.sign(target.fret - source.fret);
    });
    if (!kind && !straight) continue;
    const curve = primitives.curves.some(({ ends }) => {
      const [[leftX, leftY], [rightX, rightY]] = ends[0][0] <= ends[1][0] ? ends : ends.toReversed();
      return close(leftX, source.x, source.width / 2 + step * 0.42)
        && close(rightX, target.x, target.width / 2 + step * 0.42)
        && close(leftY, source.y, step * 1.75) && close(rightY, target.y, step * 1.75);
    });
    if (((kind === 'H' && target.fret > source.fret) || (kind === 'P' && target.fret < source.fret)) && curve) {
      source.hammerPull = true;
    } else if (kind?.startsWith('S') || straight) {
      source.slide = curve ? 'legato' : 'shift';
    }
  }
}

function tabCoverageIssue(frets, anchors, staff, left, right, bar) {
  const printed = [];
  for (const fret of frets) {
    if (fret.x <= left || fret.x >= right) continue;
    const previous = printed.at(-1);
    // A PDF can draw the same glyph twice at the same position.
    if (previous && previous.string === fret.string && previous.fret === fret.fret && previous.dead === fret.dead
      && close(previous.x, fret.x, staff.spacing * 0.08)) continue;
    printed.push(fret);
  }
  if (!printed.length) return undefined;

  const notes = anchors.flatMap(({ event, x }) => (event.strings ?? []).map(note => ({ note, x, grace: event.grace })))
    .sort((a, b) => a.x - b.x);
  const consumed = new Set();
  const missing = printed.filter(fret => {
    const match = notes.find(candidate => !consumed.has(candidate) && candidate.note.string === fret.string
      && candidate.note.fret === fret.fret && Boolean(candidate.note.dead) === Boolean(fret.dead)
      && close(candidate.x, fret.x, staff.spacing * (candidate.grace && (fret.slide || fret.hammerPull) ? 1.8 : 0.86)));
    if (match) consumed.add(match);
    return !match;
  });
  if (!missing.length) return undefined;

  const first = missing[0];
  const example = `${first.string}번 줄 ${first.dead ? '뮤트' : `${first.fret}프렛`}${missing.length > 1 ? ' 등' : ''}`;
  return { bar, kind: 'tab-coverage', message: `인쇄된 타브 ${printed.length}개 중 ${missing.length}개의 줄·프렛을 확인하지 못했습니다 (${example}).` };
}

function signatureFromSymbols(symbols, staff, xLimit, previous) {
  const signature = { beats: previous.beats, beatType: previous.beatType, key: previous.key };
  const clefEnd = staff.clefGlyph ? staff.clefGlyph.x + staff.clefGlyph.width - 1 : staff.left + 3;
  const beforeNotes = symbols.filter((glyph) => glyph.x >= clefEnd
    && glyph.x < Math.min(xLimit, staff.left + 65)
    && glyph.y > staff.bottom - staff.spacing * 0.6 && glyph.y < staff.top + staff.spacing * 0.8);
  const meter = beforeNotes.find((glyph) => ['c', 'C'].includes(glyph.value));
  if (meter) {
    signature.beats = meter.value === 'c' ? 4 : 2;
    signature.beatType = meter.value === 'c' ? 4 : 2;
  } else {
    const digits = beforeNotes.filter((glyph) => /^\d$/.test(glyph.value));
    const pair = digits.find((glyph) => digits.some((other) => other.y < glyph.y - staff.spacing
      && close(glyph.x, other.x, staff.spacing * 0.45) && [1, 2, 4, 8].includes(Number(other.value))));
    if (pair) {
      signature.beats = Number(pair.value);
      signature.beatType = Number(digits.find((glyph) => glyph.y < pair.y - staff.spacing
        && close(glyph.x, pair.x, staff.spacing * 0.45)).value);
    }
  }

  if (staff.clefGlyph && staff.clef !== 'percussion') {
    const key = beforeNotes.filter((glyph) => ['#', 'b'].includes(glyph.value) && (!meter || glyph.x < meter.x)
      && glyph.x < xLimit - staff.spacing * 1.35);
    if (key.length && key.every((glyph) => glyph.value === key[0].value)) {
      signature.key = (key[0].value === '#' ? 1 : -1) * Math.min(key.length, 7);
    } else if (meter || !key.length) {
      signature.key = 0;
    }
  }
  return signature;
}

const lyricGlyph = /^[\p{L}\p{M}\p{N}'’.,!?()\-‐‑–—－]+$/u;
const lyricDash = /^[-‐‑–—－]+$/u;

function staffLyricRows(staff, system, primitives) {
  const below = system[system.indexOf(staff) + 1];
  const floor = Math.max(staff.bottom - staff.spacing * 7, below ? midpoint(staff.bottom, below.top) : -Infinity);
  const glyphs = primitives.glyphs.filter((glyph) => !glyph.music && lyricGlyph.test(glyph.raw)
    && glyph.x >= staff.left - 3 && glyph.x <= staff.right + 2
    && glyph.y < staff.bottom - staff.spacing * 1.15 && glyph.y > floor
    && glyph.size >= staff.spacing * 1.0 && glyph.size <= staff.spacing * 3.3)
    .sort((a, b) => b.y - a.y);
  const rows = [];
  for (const glyph of glyphs) {
    const row = rows.find((row) => close(row.y, glyph.y, staff.spacing * 0.56));
    if (row) row.glyphs.push(glyph);
    else rows.push({ y: glyph.y, glyphs: [glyph] });
  }
  return rows.filter((row) => row.glyphs.some((glyph) => /\p{L}/u.test(glyph.raw)))
    .map((row) => row.glyphs.sort((a, b) => a.x - b.x));
}

function alignLyricRow(anchors, glyphs, step) {
  if (!anchors.length || !glyphs.length) return [];
  const tolerance = step * 1.52;
  const characters = glyphs.filter((glyph) => !lyricDash.test(glyph.raw)
    || anchors.some(({ x }) => close(x, glyph.x + glyph.width / 2, step * 0.55)));
  const columns = characters.length + 1;
  const costs = new Float64Array((anchors.length + 1) * columns).fill(Infinity);
  const choices = new Int16Array(costs.length);
  for (let index = 0; index <= characters.length; index++) {
    costs[anchors.length * columns + index] = (characters.length - index) * 2.15;
  }

  for (let note = anchors.length - 1; note >= 0; note--) {
    for (let start = characters.length; start >= 0; start--) {
      const state = note * columns + start;
      let best = costs[state + columns] + 0.14;
      let choice = 0;
      if (start < characters.length && costs[state + 1] + 2.15 < best) {
        best = costs[state + 1] + 2.15;
        choice = -1;
      }
      const first = characters[start];
      for (let end = start; end < Math.min(characters.length, start + 14); end++) {
        const glyph = characters[end];
        const previous = characters[end - 1];
        if (end > start && (lyricDash.test(first.raw) || lyricDash.test(glyph.raw)
          || glyph.x - previous.x - previous.width > glyph.size * 0.26)) break;
        const distance = Math.abs(anchors[note].x - midpoint(first.x, glyph.x + glyph.width));
        if (distance > tolerance) continue;
        const cost = costs[state + columns + end - start + 1] + (distance / (step * 0.72)) ** 2;
        if (cost < best) {
          best = cost;
          choice = end - start + 1;
        }
      }
      costs[state] = best;
      choices[state] = choice;
    }
  }

  const result = [];
  let note = 0;
  let start = 0;
  while (note < anchors.length && start < characters.length) {
    const choice = choices[note * columns + start];
    if (choice < 0) {
      start++;
      continue;
    }
    if (choice > 0) {
      result.push({ event: anchors[note].event, text: characters.slice(start, start + choice).map((glyph) => glyph.raw).join('') });
      start += choice;
    }
    note++;
  }
  return result;
}

function placeLyrics(rows, anchors, staff, left, right) {
  const notes = anchors.filter(({ event }) => event.pitches.length && !event.grace);
  const effectiveRows = rows.map((row) => alignLyricRow(notes, row.filter(({ x, width }) => x + width / 2 >= left - 2
    && x + width / 2 < right - 2), staff.spacing));
  for (const [verse, row] of effectiveRows.entries()) {
    if (verse >= 5) break;
    for (const { event, text } of row) {
      if (verse === 0) event.lyric = text;
      else {
        event.lyrics ??= [];
        event.lyrics[0] ??= event.lyric ?? '';
        event.lyrics[verse] = text;
      }
    }
  }
}

const chordRoot = /^[A-G/]$/;
const chordSuffix = /^(?:[A-G][#♯b♭♮]{0,2}(?:(?:maj|min|aug|dim|sus|add|omit|no|[mMΔ△ø°o+\-]|[0-9#♯b♭♮(),]|\/[0-9])+)?(?:\/[A-G][#♯b♭♮]{0,2})?|\/[A-G][#♯b♭♮]{0,2})$/;
const chordMusicCharacters = new Map([['#', '♯'], ['b', '♭'], ['n', '♮'], ['(', '('], [')', ')']]);

function staffChords(staff, primitives) {
  const step = staff.spacing;
  const glyphs = primitives.glyphs.filter((glyph) => glyph.x >= staff.left && glyph.x <= staff.right
    && glyph.y >= staff.top + step * 0.85 && glyph.y <= staff.top + step * 5.3
    && glyph.size >= step * 0.75 && glyph.size <= step * 4.5
    && (!glyph.music || chordMusicCharacters.has(glyph.value))).sort((a, b) => a.x - b.x);
  const chords = [];
  for (let index = 0; index < glyphs.length; index++) {
    const root = glyphs[index];
    if (root.music || !chordRoot.test(root.raw)) continue;
    const previous = glyphs[index - 1];
    if (previous && !previous.music && /\p{L}/u.test(previous.raw) && close(previous.y, root.y, step * 0.48)
      && root.x - previous.x - previous.width < step * 0.43) continue;
    const segments = [root.raw];
    let edge = root.x + root.width;
    let last = index;
    for (let next = index + 1; next < glyphs.length; next++) {
      const glyph = glyphs[next];
      if (glyph.x - edge > step * 0.72) break;
      if (!close(glyph.y, root.y, step * 1.25)) continue;
      const value = glyph.music ? chordMusicCharacters.get(glyph.value) : glyph.raw;
      if (/^[A-G]$/.test(value) && !segments.at(-1).endsWith('/') && chordSuffix.test(segments.join(''))) break;
      segments.push(value);
      edge = Math.max(edge, glyph.x + glyph.width);
      last = next;
    }
    const name = segments.join('');
    if (chordSuffix.test(name)) {
      chords.push({ name, x: root.x, right: edge });
      index = last;
    }
  }
  return chords;
}

function assignChordBars(chords, boundaries, spacing) {
  const bars = boundaries.slice(1).map(() => []);
  for (const chord of chords) {
    // Publishers center some symbols over an onset, with the first glyph to the left of its barline.
    const center = chord.x + Math.max(spacing * 0.47, Math.min((chord.right - chord.x) / 2, spacing * 2.7));
    const bar = boundaries.slice(1).findIndex((right) => center < right);
    bars[bar < 0 ? bars.length - 1 : bar]?.push(chord);
  }
  return bars;
}

function eventOffsets(events) {
  const offsets = new Map();
  let offset = 0;
  for (const event of events) {
    if (event.grace) continue;
    offsets.set(event, offset);
    offset += eventFraction(event);
  }
  return offsets;
}

function locateChords(chords, references, staff, left, right, signature) {
  if (!chords.length) return { placements: [], estimated: [] };
  const step = staff.spacing;
  const length = signature.beats / signature.beatType;
  const anchors = references.flatMap((reference) => {
    const offsets = eventOffsets(reference.events);
    return reference.anchors.filter(({ event }) => !event.grace)
      .map(({ event, x }) => ({ x, offset: offsets.get(event), adjusted: reference.adjusted }));
  }).sort((a, b) => a.x - b.x);
  const accurate = anchors.filter((anchor) => !anchor.adjusted);
  const grid = accurate.length >= 2 ? accurate : anchors;
  const firstX = Math.min(chords[0].x + step, grid[0]?.x ?? Infinity);
  const estimated = [];
  let previousOffset = -1;
  const placements = chords.map(({ name, x }, index) => {
    const target = x + step * 1.1;
    const atStart = index === 0 && (!grid.length || target < left + step * 4.1
      || (!references[0]?.anchors.length && x < left + (right - left) / 3)
      || anchors.some((anchor) => anchor.offset === 0 && close(anchor.x, target, step * 1.55)));
    const aligned = anchors.filter((anchor) => anchor.offset > previousOffset && close(anchor.x, target, step * 1.45))
      .sort((a, b) => Math.abs(a.x - target) - Math.abs(b.x - target))[0];
    let offset = atStart ? 0 : aligned?.offset;
    if (offset === undefined && index === 0 && (target <= firstX + step * 1.5 || target < left + step * 5)) offset = 0;
    if (offset === undefined) {
      const after = grid.find((anchor) => anchor.x >= target) ?? { x: right, offset: length };
      const before = grid.findLast((anchor) => anchor.x < target) ?? { x: firstX, offset: 0 };
      const proportion = Math.max(0, Math.min(1, (target - before.x) / Math.max(step, after.x - before.x)));
      const unit = 1 / (signature.beatType * (grid.length ? 2 : 1));
      offset = Math.round((before.offset + proportion * (after.offset - before.offset)) / unit) * unit;
      offset = Math.max(previousOffset + unit, Math.min(offset, length - unit));
      estimated.push(name);
    }
    previousOffset = offset;
    return { name, offset };
  }).filter(({ offset }) => offset >= 0 && offset < length);
  return { placements, estimated };
}

function placeChords(measure, placements) {
  const offsets = eventOffsets(measure.events);
  for (const chord of placements) {
    const event = [...offsets].find(([, offset]) => close(chord.offset, offset, 0.000001))?.[0];
    if (event && !event.chord) event.chord = chord.name;
    else (measure.chords ??= []).push(chord);
  }
}

function separatePercussion(symbols, staff, signature, shapes) {
  const step = staff.spacing;
  const rests = symbols.filter((glyph) => restDurations.has(glyph.value));
  if (!rests.some((glyph) => glyph.y > staff.top + step * 0.5 || glyph.y < staff.bottom - step * 0.55)) return null;

  const flags = symbols.filter((glyph) => flagGlyphs.has(glyph.value));
  const lanes = [[], []];
  let notes = 0;
  for (const glyph of symbols) {
    if (restDurations.has(glyph.value)) {
      lanes[glyph.y > staff.bottom + step * 2 ? 0 : 1].push(glyph);
    } else if (noteGlyphs.has(glyph.value) && (glyph.value !== 'o' || glyph.percussionFont)) {
      const rhythm = noteRhythm(glyph, flags, shapes.vertical, shapes.beams, step);
      const upper = rhythm.up ?? (glyph.y >= staff.bottom + step * 1.25);
      lanes[upper ? 0 : 1].push(glyph);
      notes++;
    } else {
      for (const lane of lanes) lane.push(glyph);
    }
  }
  if (!notes || lanes.some((lane) => !lane.some((glyph) => restDurations.has(glyph.value) || noteGlyphs.has(glyph.value)))) return null;

  const voices = lanes.map((lane) => barEvents(lane, staff, [], signature, { ...shapes, singlePercussionVoice: true },
    'percussion', { pitches: [] }));
  if (voices.some((voice) => voice.adjusted)) return null;
  const positions = voices.map(({ events, anchors }) => {
    const offsets = eventOffsets(events);
    return anchors.map(({ event, x }) => ({ offset: offsets.get(event), x }));
  });
  if (positions[0].some((a) => positions[1].some((b) => close(a.x, b.x, step * 0.66) && !close(a.offset, b.offset, 0.0001)))) {
    return null;
  }

  const timeline = new Map();
  for (const { events, anchors } of voices) {
    for (const [event, offset] of eventOffsets(events)) {
      const onset = timeline.get(offset) ?? { pitches: [], x: undefined };
      onset.pitches.push(...event.pitches);
      onset.x ??= anchors.find((anchor) => anchor.event === event)?.x;
      timeline.set(offset, onset);
    }
  }
  const length = signature.beats / signature.beatType;
  const beats = [...timeline].sort(([a], [b]) => a - b);
  const events = [];
  const anchors = [];
  for (const [index, [offset, beat]] of beats.entries()) {
    const gap = (beats[index + 1]?.[0] ?? length) - offset;
    const rhythm = percussionRhythms.find((rhythm) => close(gap, eventFraction(rhythm), 0.0001));
    if (!rhythm) return null;
    const event = { duration: rhythm.duration, pitches: [...new Set(beat.pitches)], ...(rhythm.dots ? { dots: rhythm.dots } : {}) };
    events.push(event);
    if (beat.x !== undefined) anchors.push({ event, x: beat.x });
  }
  return { events, anchors, adjusted: false };
}

function barEvents(symbols, staff, frets, signature, shapes, role, previousChord) {
  if (role === 'percussion' && !shapes.singlePercussionVoice) {
    const separated = separatePercussion(symbols, staff, signature, shapes);
    if (separated) return separated;
  }
  const { vertical, beams } = shapes;
  const flags = symbols.filter((glyph) => flagGlyphs.has(glyph.value));
  const dots = symbols.filter((glyph) => glyph.value === '.');
  const heads = symbols.filter((glyph) => noteGlyphs.has(glyph.value) && (glyph.value !== 'o' || glyph.percussionFont));
  const smallHeads = new Set(heads.filter((glyph) => glyph.graceSize
    && heads.some((target) => !target.graceSize && target.x - glyph.x > staff.spacing * 0.5
      && target.x - glyph.x < staff.spacing * 4)
    && (frets.some((fret) => close(fret.x, glyph.x + glyph.width / 2, staff.spacing * 0.85))
      || flags.some((flag) => flag.graceSize && close(flag.x, glyph.x, staff.spacing * 1.45)
        && close(flag.y, glyph.y, staff.spacing * 3)))));
  const notes = heads.filter((glyph) => glyph.size >= staff.spacing * 2.7 || smallHeads.has(glyph));
  const rests = symbols.filter((glyph) => restDurations.has(glyph.value));
  const accidentals = symbols.filter((glyph) => ['#', 'b', 'n', '♮', '♭', '♯'].includes(glyph.value));
  const sorted = [...notes, ...rests].sort((a, b) => a.x - b.x || b.y - a.y);
  const grouped = [];
  const rhythms = new Map(notes.map((glyph) => [glyph, noteRhythm(glyph, flags, vertical, beams, staff.spacing)]));
  for (const glyph of sorted) {
    const event = grouped.at(-1);
    const rest = restDurations.has(glyph.value);
    const grace = smallHeads.has(glyph);
    const sharesStem = !rest && event && !event.rest && close(event.x, glyph.x, staff.spacing * 1.35)
      && event.glyphs.some((note) => close(rhythms.get(note)?.x ?? NaN, rhythms.get(glyph)?.x ?? NaN, 0.5));
    const collision = !rest && event && !event.rest && staggeredNoteheads.has(glyph.value)
      && close(event.x, glyph.x, Math.max(staff.spacing * 1.22, glyph.width * 1.05))
      && event.glyphs.some((note) => note.value === glyph.value && close(note.y, glyph.y, staff.spacing * 0.61)
        && !close(note.y, glyph.y, 1));
    if (event && event.grace === grace && (close(event.x, glyph.x, staff.spacing * 0.54) || sharesStem || collision)) {
      if (!rest) {
        if (event.rest) event.glyphs = [];
        event.rest = false;
        event.glyphs.push(glyph);
      }
    } else {
      grouped.push({ x: glyph.x, glyphs: [glyph], rest, grace });
    }
  }

  const length = signature.beats / signature.beatType;
  const columns = grouped.map(({ glyphs }) => {
    const centers = glyphs.map((note) => note.x + note.width / 2).sort((a, b) => a - b);
    return midpoint(centers[Math.floor((centers.length - 1) / 2)], centers[Math.floor(centers.length / 2)]);
  });
  const accidentalState = new Map();
  const events = [];
  const anchors = [];
  for (let index = 0; index < grouped.length; index++) {
    const group = grouped[index];
    const glyph = group.glyphs[0];
    if (group.rest) {
      const duration = restDurations.get(glyph.value);
      if (glyph.value !== '∑' || grouped.length === 1) {
        const dot = dots.some((mark) => mark.x > glyph.x + glyph.width * 0.5 && mark.x < glyph.x + glyph.width + staff.spacing
          && Math.abs(mark.y - glyph.y) <= staff.spacing * 0.8);
        const event = { duration, pitches: [], ...(duration > 1 && dot ? { dots: 1 } : {}) };
        events.push(event);
        anchors.push({ event, x: glyph.x + glyph.width / 2 });
      }
      continue;
    }

    const groupRhythms = group.glyphs.map((note) => rhythms.get(note));
    const counts = new Map();
    for (const rhythm of groupRhythms) {
      if (rhythm.x === undefined && groupRhythms.some((item) => item.x !== undefined)) continue;
      counts.set(rhythm.duration, (counts.get(rhythm.duration) ?? 0) + 1);
    }
    const duration = [...counts].sort(([a, countA], [b, countB]) => countB - countA || b - a)[0][0];
    const dot = group.glyphs.some((note) => dots.some((mark) => mark.x > note.x + note.width * 0.65
      && mark.x < Math.min(grouped[index + 1]?.x ?? Infinity, note.x + note.width + staff.spacing * 1.25)
      && Math.abs(mark.y - note.y) < staff.spacing * 0.6));
    let pitches = [];
    let strings;
    if (group.glyphs.every((note) => note.value === 'Û')) {
      pitches = previousChord.pitches;
      strings = previousChord.strings;
    } else if (role === 'percussion') {
      pitches = group.glyphs.map((note) => drumPitch(note, staff));
    } else {
      const deadHeads = group.glyphs.filter((note) => note.value === '¿').length;
      const melodicHeads = group.glyphs.filter((note) => note.value !== '¿');
      const semitone = signature.key < 0 ? -1 : 1;
      const order = signature.key < 0 ? flatOrder : sharpOrder;
      pitches = melodicHeads.map((note) => {
        const degree = diatonicIndex(note, staff);
        const letter = positiveMod(degree, 7);
        const accidental = accidentals.findLast((other) => other.x < note.x && other.x > note.x - staff.spacing * 3.3
          && other.x > (grouped[index - 1]?.x ?? -Infinity) && close(other.y, note.y, staff.spacing * 0.38));
        if (accidental) {
          const difference = ['#', '♯'].includes(accidental.value) ? 1 : ['b', '♭'].includes(accidental.value) ? -1 : 0;
          accidentalState.set(degree, difference);
        }
        const alteration = accidentalState.get(degree) ?? (order.slice(0, Math.abs(signature.key)).includes(letter) ? semitone : 0);
        const guitarOctave = role === 'guitar' || role === 'bass' ? 12 : 0;
        return (Math.floor(degree / 7) + 1) * 12 + degrees[letter] + alteration - guitarOctave;
      }).filter((pitch) => pitch >= 0 && pitch <= 127);

      const expectedX = columns[index];
      const distanceToAdjacentColumn = (x) => Math.min(
        Math.abs(x - (columns[index - 1] ?? -Infinity)),
        Math.abs(x - (columns[index + 1] ?? Infinity)),
      );
      const neighbors = frets.filter((fret) => close(fret.x, expectedX, staff.spacing
        * (group.grace && (fret.slide || fret.hammerPull) ? 1.8 : 0.86))
        && Math.abs(fret.x - expectedX) <= distanceToAdjacentColumn(fret.x));
      const tabPitch = (fret) => shapes.tuning[fret.string - 1] + fret.fret + shapes.capo;
      // A full stack of printed frets can supply one missing notehead at an existing, unambiguous onset.
      const completeTabChord = shapes.tuning && !group.grace && !deadHeads && pitches.length >= 3
        && new Set(pitches).size === melodicHeads.length
        && neighbors.length === shapes.tuning.length && neighbors.length === melodicHeads.length + 1
        && melodicHeads.every((note) => staggeredNoteheads.has(note.value))
        && groupRhythms.every((rhythm) => rhythm.duration === duration)
        && neighbors.every((fret) => !fret.dead && fret.x > shapes.left && fret.x < shapes.right
          && close(fret.x, neighbors[0].x, staff.spacing * 0.3)
          && Math.abs(fret.x - expectedX) + staff.spacing * 0.75 < distanceToAdjacentColumn(fret.x))
        && pitches.every((pitch) => neighbors.some((fret) => tabPitch(fret) === pitch));
      if (completeTabChord || (neighbors.length === melodicHeads.length + deadHeads
        && neighbors.filter((fret) => fret.dead).length <= deadHeads)) {
        strings = [...new Map(neighbors.map(({ string, fret, slide, hammerPull, dead }) => [string, {
          string, fret, ...(slide ? { slide } : {}), ...(hammerPull ? { hammerPull } : {}), ...(dead ? { dead: true } : {}),
        }])).values()];
        if (strings.length !== neighbors.length) strings = undefined;
      }
      if (strings && shapes.tuning) pitches = strings.filter((tab) => !tab.dead)
        .map(tabPitch);
    }
    pitches = [...new Set(pitches)];
    if (pitches.length && !group.grace) {
      previousChord.pitches = pitches;
      previousChord.strings = strings?.filter((tab) => !tab.dead).map(({ string, fret }) => ({ string, fret }));
    }
    const event = {
      duration, pitches,
      ...(group.grace ? { grace: 'before' } : dot ? { dots: 1 } : {}),
      ...(strings ? { strings } : {}),
    };
    events.push(event);
    anchors.push({ event, x: columns[index] });
  }
  return fitBar(events, length, anchors);
}

function eventFraction(event) {
  if (event.grace) return 0;
  return (2 - 2 ** -(event.dots ?? 0)) / event.duration
    * (event.tupletDenominator ?? 1) / (event.tupletNumerator ?? 1);
}

function rhythmFitIssue(bar, { beats, beatType }, alternate = false) {
  const source = alternate ? '두 번째 반복에서 읽은' : '읽은';
  return { bar, kind: 'rhythm-fit', message: `${source} 음가 합계가 ${beats}/${beatType} 박자와 달라 음가나 쉼표를 보정했습니다.` };
}

function fitBar(events, length, anchors) {
  if (events.length === 0 || (events.length === 1 && events[0].duration === 1 && !events[0].pitches.length && !events[0].strings?.length)) {
    return { events: restEvents(length), anchors: [], adjusted: false };
  }
  const total = events.reduce((sum, event) => sum + eventFraction(event), 0);
  if (close(total, length, 0.001)) return { events, anchors, adjusted: false };

  // Preserve the recognized pitches even when the printed rhythm has overlapping voices.
  const resized = [];
  let remaining = length;
  for (const [index, event] of events.entries()) {
    if (event.grace) {
      resized.push(event);
      continue;
    }
    const following = events.slice(index + 1).filter((later) => !later.grace).length;
    const fraction = eventFraction(event);
    if (fraction <= remaining - following / 64 + 0.001) {
      resized.push(event);
      remaining -= fraction;
      continue;
    }
    const capacity = remaining - following / 64;
    const duration = durationValues.find((value) => 1 / value <= capacity + 0.001);
    if (!duration) break;
    delete event.dots;
    event.duration = duration;
    resized.push(event);
    remaining -= 1 / duration;
  }
  while (resized.at(-1)?.grace) resized.pop();
  return { events: [...resized, ...restEvents(remaining)], anchors: anchors.filter(({ event }) => resized.includes(event)), adjusted: true };
}

function restEvents(length) {
  const events = [];
  for (const duration of durationValues) {
    while (length >= 1 / duration - 0.001) {
      length -= 1 / duration;
      events.push({ duration, pitches: [] });
    }
  }
  return events;
}

function pageTracks(system, symbols, requestedRole, vocalGuide = false) {
  const groups = [];
  for (const [index, staff] of system.entries()) {
    if (staff.tab) {
      const previous = groups.at(-1);
      if (previous && !previous.tab) {
        previous.tab = staff;
        previous.role = staff.stringCount === 4 || staff.stringCount === 5 || previous.staff.clef === 'bass' ? 'bass' : 'guitar';
      }
      continue;
    }
    const inferred = staff.clef === 'percussion' ? 'percussion' : staff.clef === 'bass' ? 'bass'
      : index === 0 ? 'vocal' : 'keyboard';
    groups.push({ staff, role: inferred, symbols: symbols.get(staff) });
  }
  if (requestedRole === 'keyboard') {
    if (!vocalGuide && !groups.some((group) => group.role === 'keyboard') && groups.length === 1) {
      return groups.filter((group) => group.role !== 'percussion');
    }
    return groups.filter((group) => group.role === 'keyboard' || group.role === 'bass' && !group.tab);
  }
  return groups.filter((group) => group.role === requestedRole);
}

function labelKeyboardTracks(groups, system, primitives, layout) {
  const indices = new Set();
  const pairs = groups.map((group, ordinal) => {
    const { staff } = group;
    const following = system[system.indexOf(staff) + 1];
    const label = primitives.words.find(({ str, transform }) => /^<[^>]+>$/.test(str.trim())
      && transform[4] >= staff.left && transform[4] <= staff.left + 65
      && transform[5] <= staff.bottom && transform[5] > Math.max(staff.bottom - staff.spacing * 5.25, following?.top ?? -Infinity));
    const names = label?.str.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const namedIndex = names.length ? layout.names.findIndex((aliases) => names.some((name) => aliases?.has(name))) : -1;
    let index = namedIndex >= 0 ? namedIndex : groups.length === 1 && layout.last.length === 1 ? layout.last[0] : ordinal;
    while (indices.has(index)) index++;
    indices.add(index);
    const aliases = layout.names[index] ??= new Set();
    for (const name of names) aliases.add(name);
    return [index, group];
  });
  layout.last = [...indices];
  return pairs;
}

function readTitle(primitives) {
  const words = primitives.words.filter((word) => word.transform[5] > primitives.height * 0.67 && /[\p{L}\p{N}]/u.test(word.str));
  const largest = words.sort((a, b) => b.height - a.height)[0];
  if (!largest || largest.height < 14) return undefined;
  const title = words.filter((word) => close(word.height, largest.height, 1)
    && close(word.transform[5], largest.transform[5], 2))
    .sort((a, b) => a.transform[4] - b.transform[4]).map((word) => word.str.trim()).join(' ');
  return title || undefined;
}

function readTempo(primitives) {
  const match = primitives.words.map(({ str }) => str).join(' ').match(/=\s*(\d{2,3})(?:\D|$)/);
  const tempo = Number(match?.[1]);
  return tempo >= 25 && tempo <= 300 ? tempo : undefined;
}

function readCapo(primitives) {
  const line = primitives.words.map(({ str }) => str).join(' ');
  return Number(line.match(/\bcapo(?:\s+on)?\s*(?:[=:]\s*)?(\d{1,2})/i)?.[1] ?? 0);
}

function missingMeasures(signatures) {
  return signatures.map(({ beats, beatType, chordPlacements }) => {
    const measure = { beats, beatType, events: restEvents(beats / beatType) };
    if (chordPlacements) placeChords(measure, chordPlacements);
    return measure;
  });
}

function simileBars(staff, symbols, boundaries) {
  const repeats = new Map();
  const musicIn = (bar) => symbols.some((glyph) => noteGlyphs.has(glyph.value)
    && insideBar(glyph, boundaries[bar], boundaries[bar + 1]));
  for (const glyph of symbols) {
    const centerY = midpoint(staff.top, staff.bottom) - (glyph.value === '«' ? staff.spacing * 0.65 : 0);
    if (!['Ô', '«'].includes(glyph.value)
      || !close(glyph.y, centerY, staff.spacing * 0.8)) continue;
    const center = glyph.x + glyph.width / 2;
    if (glyph.value === 'Ô') {
      const bar = boundaries.findIndex((x, index) => index > 0 && x > center) - 1;
      if (bar >= 0 && !musicIn(bar)) repeats.set(bar, 1);
    } else {
      const boundary = boundaries.findIndex((x, index) => index > 0 && index < boundaries.length - 1
        && close(x, center, staff.spacing * 0.8));
      if (boundary > 0 && !musicIn(boundary - 1) && !musicIn(boundary)) {
        repeats.set(boundary - 1, 2);
        repeats.set(boundary, 2);
      }
    }
  }
  return repeats;
}

function repeatedEvents(track, back, signature) {
  const source = track.measures.at(-back);
  if (!source || source.beats !== signature.beats || source.beatType !== signature.beatType) return null;
  const events = structuredClone(source.events);
  for (const event of events) {
    delete event.chord;
    delete event.lyric;
    delete event.lyrics;
  }
  const last = events.findLast((event) => event.pitches.length && !event.grace);
  if (last) {
    track.previousChord.pitches = last.pitches;
    track.previousChord.strings = last.strings?.filter((tab) => !tab.dead).map(({ string, fret }) => ({ string, fret }));
  }
  return { events, anchors: [], adjusted: false };
}

function readAlternatePercussion(system, primary, track, primitives, shapes) {
  const staff = system[0];
  const symbols = staffSymbols(staff, system, primitives.glyphs);
  const { boundaries, multiplicities, start, signature } = primary;
  let measureIndex = start;
  let adjustedBars = 0;
  const measures = track.alternateMeasures ??= [];
  for (const [bar, left] of boundaries.slice(0, -1).entries()) {
    const right = boundaries[bar + 1];
    const inside = symbols.filter((glyph) => insideBar(glyph, left, right));
    const simile = inside.some((glyph) => glyph.value === 'Ô');
    const preceding = measures.at(-1);
    const original = preceding?.index === measureIndex - 1 ? preceding.measure : track.measures[measureIndex - 1];
    const result = simile && original ? { events: structuredClone(original.events), adjusted: false }
      : barEvents(inside, staff, [], signature, shapes, 'percussion', { pitches: [] });
    if (result.adjusted) {
      adjustedBars++;
      track.issues.push(rhythmFitIssue(measureIndex + 1, signature, true));
    }
    measures.push({
      index: measureIndex,
      measure: { beats: signature.beats, beatType: signature.beatType, clef: 'neutral', events: result.events },
    });
    measureIndex += multiplicities[bar];
  }
  return adjustedBars;
}

async function recognizeStructure(page) {
  const primitives = await pagePrimitives(page);
  const vertical = verticalLines(primitives);
  const systems = findSystems(findStaves(primitives), vertical);
  const anchors = systems.map((system) => printedMeasure(system, primitives.words));
  return { primitives, vertical, systems, anchors };
}

export async function extractVectorScore(pages, options = {}) {
  if (!pages.length) return null;
  const requestedRole = instrumentRole(options.instrument);
  const tracks = [];
  const signatures = [];
  const repeatSections = [];
  let repeatStart;
  const keyboardLayout = { names: [], last: [] };
  let vocalGuide = false;
  let title;
  let tempo;
  let capo = 0;
  let foundStaves = 0;
  let adjustedBars = 0;
  const chordIssues = [];
  let structure = await recognizeStructure(pages[0]);
  for (let index = 0; index < pages.length; index++) {
    const { primitives, vertical, systems, anchors } = structure;
    if (!primitives.musicFonts.size) return null;
    if (!systems.length) return null;
    if (index === 0) {
      title = readTitle(primitives);
      capo = readCapo(primitives);
      vocalGuide = requestedRole === 'keyboard' && primitives.words.some(({ str, transform }) =>
        /^(?:vocals?|보컬)\s*[&/+]/i.test(str.trim()) && transform[4] > primitives.width * 0.67 && transform[5] > primitives.height * 0.78);
    }
    tempo ??= readTempo(primitives);
    const beams = [...primitives.fills, ...strokeBeams(primitives.lines)];
    structure = pages[index + 1] ? await recognizeStructure(pages[index + 1]) : null;
    if (index === 0 && anchors[0] === null) anchors[0] = 1;
    let previousPrimary;

    for (const [systemIndex, system] of systems.entries()) {
      if (system.barlines.length < 2) continue;
      const firstStaff = system[0];
      const lastSystem = systems[systemIndex - 1];
      if (requestedRole === 'percussion' && tracks[0] && previousPrimary && anchors[systemIndex] === null
        && firstStaff.clef === 'percussion' && lastSystem?.[0]?.clef === 'percussion'
        && vertical.some((line) => close(line.x, firstStaff.left, 2)
          && line.top >= lastSystem[0].top - 0.65 && line.bottom <= firstStaff.bottom + 0.65)) {
        adjustedBars += readAlternatePercussion(system, previousPrimary, tracks[0], primitives, { vertical, beams });
        continue;
      }
      const anchor = anchors[systemIndex];
      const nextAnchor = anchors.slice(systemIndex + 1).find((value) => value !== null) ?? structure?.anchors[0];
      const expected = anchor && nextAnchor ? nextAnchor - anchor : 0;
      let boundaries = system.barlines;
      if (expected > 0 && boundaries.length - 1 > expected && boundaries.length - 1 - expected <= 2) {
        boundaries = removeExtraBoundaries(boundaries, expected);
      }
      const count = boundaries.length - 1;
      const multiplicities = boundaries.slice(0, -1).map((left, bar) => multiMeasureRest(firstStaff, left, boundaries[bar + 1], primitives, beams));
      const expandedCount = multiplicities.reduce((sum, value) => sum + value, 0);
      const symbols = new Map(system.map((staff) => [staff, staffSymbols(staff, system, primitives.glyphs)]));
      const groups = pageTracks(system, symbols, requestedRole, vocalGuide);
      const currentTracks = vocalGuide ? labelKeyboardTracks(groups, system, primitives, keyboardLayout) : [...groups.entries()];
      const currentIndices = new Set(currentTracks.map(([trackIndex]) => trackIndex));
      foundStaves += groups.length;
      const meterSymbols = symbols.get(system[0]);
      const firstNote = meterSymbols.find((glyph) => noteGlyphs.has(glyph.value) || restDurations.has(glyph.value));
      const systemSignature = signatureFromSymbols(meterSymbols, system[0], firstNote?.x ?? system[0].left + 60,
        signatures.at(-1) ?? { beats: 4, beatType: 4, key: 0 });
      const printedChords = assignChordBars(staffChords(firstStaff, primitives), boundaries, firstStaff.spacing);
      const repeats = repeatMarkers(system, boundaries, primitives);
      const barReferences = Array.from({ length: count }, () => []);

      for (const [trackIndex, group] of currentTracks) {
        const { staff, tab } = group;
        const previous = tracks[trackIndex] ??= {
          measures: missingMeasures(signatures),
          previousChord: { pitches: [] },
          role: group.role,
          issues: [],
        };
        staff.clef ??= previous.clef ?? (group.role === 'bass' ? 'bass' : group.role === 'percussion' ? 'percussion' : 'treble');
        previous.clef = staff.clef;
        const musical = group.symbols.filter((glyph) => glyph.value !== 'q');
        const firstGroupNote = musical.find((glyph) => noteGlyphs.has(glyph.value) || restDurations.has(glyph.value));
        const signature = signatureFromSymbols(musical, staff, firstGroupNote?.x ?? staff.left + 60, {
          ...systemSignature,
          key: previous.key ?? systemSignature.key,
        });
        previous.key = signature.key;
        const frets = tabFrets(tab, primitives);
        tabTechniques(tab, frets, primitives);
        if (tab) previous.tuning = openStringTunings(tab, group.role);
        const lyricRows = group.role === 'vocal' ? staffLyricRows(staff, system, primitives) : [];
        const repeats = simileBars(staff, musical, boundaries);

        for (let bar = 0; bar < count; bar++) {
          const left = boundaries[bar];
          const right = boundaries[bar + 1];
          const inside = musical.filter((glyph) => insideBar(glyph, left, right));
          inside.push(...readTabEndRests(tab, inside, primitives, left, right));
          const repeat = repeats.get(bar);
          const result = (repeat && repeatedEvents(previous, repeat, signature))
            || barEvents(inside, staff, frets, signature, { vertical, beams, tuning: previous.tuning, capo, left, right }, group.role,
              previous.previousChord);
          const sourceBar = previous.measures.length + 1;
          const issue = tabCoverageIssue(frets, result.anchors, staff, left, right, sourceBar);
          if (issue) previous.issues.push(issue);
          if (lyricRows.length) placeLyrics(lyricRows, result.anchors, staff, left, right);
          if (result.adjusted) {
            adjustedBars++;
            previous.issues.push(rhythmFitIssue(sourceBar, signature));
          }
          const measure = {
            beats: signature.beats, beatType: signature.beatType,
            clef: staff.clef === 'percussion' ? 'neutral' : staff.clef,
            keySignature: signature.key,
            events: result.events,
          };
          barReferences[bar].push({ staff, result, measure });
          previous.measures.push(measure);
          for (let repeat = 1; repeat < multiplicities[bar]; repeat++) {
            previous.measures.push({ ...measure, events: restEvents(signature.beats / signature.beatType) });
          }
        }
      }
      const nextSignatures = Array.from({ length: expandedCount }, () => ({ ...systemSignature }));
      let absoluteBar = signatures.length;
      for (const [bar, entries] of barReferences.entries()) {
        if (repeats[bar]?.start) repeatStart = absoluteBar;
        if (repeats[bar]?.end) {
          const first = repeatStart ?? (repeatSections.at(-1)?.end ?? -1) + 1;
          repeatSections.push({ start: first, end: absoluteBar + multiplicities[bar] - 1 });
          repeatStart = undefined;
        }
        const left = boundaries[bar];
        const right = boundaries[bar + 1];
        const names = printedChords[bar];
        if (names.length) {
          const references = entries.map(({ result }) => result);
          if (!entries.some(({ staff }) => staff === firstStaff)) {
            const inside = meterSymbols.filter((glyph) => insideBar(glyph, left, right));
            references.unshift(barEvents(inside, firstStaff, [], systemSignature, { vertical, beams },
              firstStaff.clef === 'percussion' ? 'percussion' : 'vocal', { pitches: [] }));
          }
          const { placements, estimated } = locateChords(names, references, firstStaff, left, right, systemSignature);
          if (estimated.length) chordIssues.push({
            bar: absoluteBar + 1,
            kind: 'chord-offset',
            message: `코드 ${estimated.join(', ')}의 박 위치를 PDF의 가로 위치로 추정했습니다.`,
          });
          nextSignatures[absoluteBar - signatures.length].chordPlacements = placements;
          for (const { measure } of entries) placeChords(measure, placements);
        }
        absoluteBar += multiplicities[bar];
      }
      for (const [trackIndex, track] of tracks.entries()) {
        if (track && !currentIndices.has(trackIndex)) track.measures.push(...missingMeasures(nextSignatures));
      }
      previousPrimary = { boundaries, multiplicities, start: signatures.length, signature: systemSignature };
      signatures.push(...nextSignatures);
    }
  }

  if (!foundStaves || !tracks.some((track) => track.measures.some((bar) => bar.events.some((event) => event.pitches.length)))) return null;
  const names = { guitar: '기타', bass: '베이스', keyboard: '건반', vocal: '보컬', percussion: '드럼' };
  const defaultInstruments = { guitar: 27, bass: 33, keyboard: 0, vocal: 53, percussion: 'drums' };
  const parts = tracks.map(({ measures, role, tuning, alternateMeasures, issues }, index) => {
    const trackIssues = [...issues, ...chordIssues].sort((a, b) => a.bar - b.bar);
    return {
      name: `${names[role]}${tracks.length > 1 ? ` ${index + 1}` : ''}`,
      instrument: role === requestedRole ? options.instrument ?? defaultInstruments[role] : defaultInstruments[role],
      measures,
      ...(trackIssues.length ? { issues: trackIssues } : {}),
      ...(alternateMeasures?.length ? { alternateMeasures } : {}),
      ...(tuning ? { tuning: tuning.toReversed(), ...(capo ? { capo } : {}) } : {}),
    };
  });
  const warnings = [];
  if (adjustedBars) warnings.push(`박자 합계가 맞지 않는 마디 ${adjustedBars}개를 보정했습니다. 원본과 대조해 주세요.`);
  if (chordIssues.length) {
    const sample = chordIssues.slice(0, 10).map(issue => issue.bar).join(', ');
    const rest = chordIssues.length > 10 ? ` 외 ${chordIssues.length - 10}개` : '';
    warnings.push(`코드가 음표나 쉼표와 정렬되지 않은 마디(${sample}${rest})는 PDF의 가로 위치로 박을 추정했습니다.`);
  }
  return { title, tempo, parts, warnings, ...(repeatSections.length ? { repeatSections } : {}) };
}
