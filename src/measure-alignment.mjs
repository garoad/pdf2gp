import { countNotes, eventLength, formatNotation, parseNotation } from './notation.mjs';

function playbackOrder(count, sections) {
  if (!sections?.length) return null;
  const order = [];
  let first = 0;
  for (const { start, end } of sections) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < first || end < start || end >= count) return null;
    for (let index = first; index <= end; index++) order.push({ index, pass: 0 });
    for (let index = start; index <= end; index++) order.push({ index, pass: 1 });
    first = end + 1;
  }
  for (let index = first; index < count; index++) order.push({ index, pass: 0 });
  return order.length <= 1000 ? order : null;
}

function measureForPass(measure, pass) {
  const verse = event => {
    if (!event.lyrics?.length) return event;
    const { lyrics, lyric, ...note } = event;
    const text = lyrics[pass] ?? lyric ?? lyrics[0];
    return text === undefined ? note : { ...note, lyric: text };
  };
  const voices = (measure.voices || [measure.events]).map(voice => voice.map(verse));
  return { ...measure, events: voices[0], ...(measure.voices && { voices }) };
}

function expandWrittenPart(measures, order, sections, alternatives = new Map()) {
  return order.map(({ index, pass }) => {
    const source = pass ? alternatives.get(index) ?? measures[index] : measures[index];
    const { repeatStart, repeatEnd, pickup, ...measure } = source;
    const expanded = sections.some(({ start, end }) => index >= start && index <= end) ? measureForPass(measure, pass) : measure;
    return { ...expanded, ...(index === 0 && !pass && pickup && { pickup }) };
  });
}

function lyricText(measure) {
  return measure.events.map(event => event.lyric ?? event.lyrics?.[0] ?? '').join('')
    .normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

function melodyOnsets(measure) {
  const notes = new Map();
  let offset = 0;
  for (const event of measure.events) {
    if (event.grace) continue;
    if (event.pitches.length === 1) notes.set(Math.round(offset * 3840), event.pitches[0]);
    offset += eventLength(event);
  }
  return notes;
}

function matchesGuide(melody, reference, capo) {
  let phrases = 0, samePhrases = 0, onsets = 0, samePitch = 0, capoPitch = 0;
  for (const [index, bar] of melody.entries()) {
    const guide = reference[index];
    if (guide.beats !== bar.beats || guide.beatType !== bar.beatType) return false;
    const words = lyricText(bar);
    const referenceWords = lyricText(guide);
    if (words && referenceWords) {
      phrases++;
      if (words === referenceWords) samePhrases++;
    }
    const guideNotes = melodyOnsets(guide);
    for (const [offset, pitch] of melodyOnsets(bar)) {
      const other = guideNotes.get(offset);
      if (other === undefined) continue;
      onsets++;
      if (pitch === other) samePitch++;
      if (pitch === other + capo) capoPitch++;
    }
  }
  if (phrases >= 8 && samePhrases < phrases * 0.8) return false;
  const pitchedMatches = Math.max(samePitch, capoPitch);
  return onsets >= 24 && pitchedMatches >= onsets * (phrases >= 8 ? 0.8 : 0.92);
}

const titleKey = title => typeof title === 'string' ? title.trim().normalize('NFC').toLowerCase() : '';
const sameSections = (one, other) => one?.length === other.length && one.every(({ start, end }, index) =>
  start === other[index].start && end === other[index].end);

function alignedPart(index, measures) {
  return { index, notation: formatNotation(measures), measures: measures.length, noteCount: countNotes(measures) };
}

export function alignParts(parts, guides) {
  const warnings = [];
  const references = guides.flatMap(({ title, notation, capo }) => {
    if (!titleKey(title) || typeof notation !== 'string') return [];
    return [{ title: titleKey(title), measures: parseNotation(notation), capo: Number.isInteger(capo) ? capo : 0 }];
  });

  for (const [index, part] of parts.entries()) {
    if (!Number.isInteger(part.instrument) || part.instrument < 52 || part.instrument > 54 || !Array.isArray(part.repeatSections)) continue;
    if (typeof part.notation !== 'string') continue;
    const source = parseNotation(part.notation);
    const order = playbackOrder(source.length, part.repeatSections);
    if (!order) continue;
    const melody = expandWrittenPart(source, order, part.repeatSections);
    const reference = references.find(guide => guide.title === titleKey(part.title)
      && guide.measures.length === melody.length && matchesGuide(melody, guide.measures, guide.capo));
    if (!reference) continue;

    const updates = [alignedPart(index, melody)];
    for (const [drumIndex, drum] of parts.entries()) {
      if (drum.instrument !== 'drums' || titleKey(drum.title) !== reference.title || typeof drum.notation !== 'string'
          || !sameSections(drum.repeatSections, part.repeatSections)) continue;
      const measures = parseNotation(drum.notation);
      if (measures.length !== source.length) continue;
      const alternatives = new Map((drum.alternateNotation || []).map(({ index, notation }) => [index, parseNotation(notation)[0]]));
      if (alternatives.size && order.some(({ index, pass }) => pass && !alternatives.get(index))) {
        warnings.push('드럼 악보의 두 번째 연주 일부를 확인하지 못했습니다. 드럼 파트의 반복 구간을 확인해 주세요.');
        continue;
      }
      updates.push(alignedPart(drumIndex, expandWrittenPart(measures, order, drum.repeatSections, alternatives)));
    }

    return { parts: updates, concertKeys: melody.map(bar => bar.keySignature ?? 0), warnings };
  }
  return { parts: [], warnings };
}
