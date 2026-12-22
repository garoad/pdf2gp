const durations = [1, 2, 4, 8, 16, 32, 64, 128, 256];
const pitchesByName = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };
const pitchNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const clefs = ['treble', 'bass', 'alto', 'tenor', 'neutral'];
const slideTypes = { '~': 'legato', '>': 'shift' };
const slideMarks = { legato: '~', shift: '>' };
const quotedText = String.raw`"(?:[^"\\\r\n]|\\.)*"`;
const annotation = new RegExp(String.raw`^\{([a-zA-Z0-9]+)\s*:\s*(${quotedText}|\[\s*\d+(?:\.\d+)?\s*,\s*${quotedText}\s*\])\s*\}`);

function splitNotation(source, separator) {
  const pieces = [];
  let start = 0;
  let inAnnotation = false;
  let quoted = false;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (quoted) {
      if (char === '\\') index++;
      else if (char === '"') quoted = false;
    } else if (inAnnotation) {
      if (char === '"') quoted = true;
      else if (char === '}') inAnnotation = false;
    } else if (char === '{') {
      inAnnotation = true;
    } else if (separator.test(char)) {
      pieces.push(source.slice(start, index));
      start = index + 1;
    }
  }
  pieces.push(source.slice(start));
  return pieces;
}

function readAnnotation(source) {
  const match = annotation.exec(source);
  if (!match) throw new Error('가사·코드 표기를 확인해 주세요. 예를 들어 {lyric:"우"} 또는 {chord:"G"}처럼 입력합니다.');
  try {
    return { key: match[1], value: JSON.parse(match[2]), length: match[0].length };
  } catch {
    throw new Error('가사·코드의 따옴표와 특수 문자 표기를 확인해 주세요.');
  }
}

function chordName(value) {
  if (typeof value !== 'string' || !value.trim() || /[\r\n]/.test(value)) throw new Error('코드 이름을 한 줄로 입력해 주세요.');
  return value.trim();
}

function readEventAnnotations(event, source) {
  while (source) {
    const { key, value, length } = readAnnotation(source);
    if (key === 'chord') {
      event.chord = chordName(value);
    } else if (/^lyric[2-5]?$/.test(key) && typeof value === 'string') {
      if (key === 'lyric') event.lyric = value;
      else (event.lyrics ??= [])[Number(key.at(-1)) - 1] = value;
    } else {
      throw new Error(`음표에 붙일 수 있는 가사·코드 표기를 사용해 주세요 (${key}).`);
    }
    source = source.slice(length);
  }
}

export function pitchToMidi(name) {
  const match = /^([A-Ga-g])([#♯b♭]{0,2})(-?\d{1,2})$/.exec(name);
  if (!match) return null;
  const [, pitch, accidental, octave] = match;
  const alteration = [...accidental].reduce((sum, char) => sum + ('#♯'.includes(char) ? 1 : -1), 0);
  const midi = (Number(octave) + 1) * 12 + pitchesByName[pitch.toUpperCase()] + alteration;
  return midi >= 0 && midi <= 127 ? midi : null;
}

export function eventLength(event) {
  if (event.grace) return 0;
  const dots = event.dots || 0;
  const tuplet = (event.tupletDenominator || 1) / (event.tupletNumerator || 1);
  return (2 - 2 ** -dots) * tuplet / event.duration;
}

function parseEvent(token) {
  const annotationStart = token.indexOf('{');
  const stem = annotationStart < 0 ? token : token.slice(0, annotationStart);
  const gracePrefix = /^(go|g)(?=\[|[A-G]|\d{1,2}:)/.exec(stem)?.[0];
  const body = gracePrefix ? stem.slice(gracePrefix.length) : stem;
  const match = /^(\[[^\]]+\]|[^/\s]+)\/(\d+)(\.{0,2})(?:t(\d{1,2}):(\d{1,2}))?$/i.exec(body);
  if (!match) throw new Error(`음표 형식을 확인해 주세요 (${token}).`);
  const [, notes, value, dots, numerator, denominator] = match;
  const duration = Number(value);
  if (!durations.includes(duration)) throw new Error(`지원하는 음가를 사용해 주세요 (${token}).`);
  const event = { pitches: [], duration };
  if (gracePrefix) event.grace = gracePrefix === 'go' ? 'on' : 'before';
  if (dots.length) event.dots = dots.length;
  if (numerator) {
    event.tupletNumerator = Number(numerator);
    event.tupletDenominator = Number(denominator);
    if (event.tupletNumerator < 2 || event.tupletDenominator < 1) throw new Error(`잇단음표 비율을 확인해 주세요 (${token}).`);
  }
  if (annotationStart >= 0) readEventAnnotations(event, token.slice(annotationStart));
  if (notes.toUpperCase() === 'R') return event;

  const strings = [];
  const pitchSlides = [];
  for (const markedNote of notes.replace(/^\[|\]$/g, '').split('+')) {
    const mark = markedNote.at(-1);
    const slide = slideTypes[mark];
    const hammerPull = mark === '^';
    const note = slide || hammerPull ? markedNote.slice(0, -1) : markedNote;
    const tab = /^(\d{1,2}):(\d{1,2}|x)$/i.exec(note);
    if (!tab) {
      if (hammerPull) throw new Error('해머온·풀오프는 줄 번호와 프렛을 입력한 음표에 표시해 주세요.');
      const pitch = pitchToMidi(note);
      if (pitch === null) throw new Error(`음높이 또는 줄 번호·프렛을 확인해 주세요 (${note}).`);
      if (!event.pitches.includes(pitch)) event.pitches.push(pitch);
      if (slide && !pitchSlides.some(item => item.pitch === pitch)) pitchSlides.push({ pitch, slide });
      continue;
    }
    const string = Number(tab[1]);
    const dead = tab[2].toLowerCase() === 'x';
    const fret = dead ? 0 : Number(tab[2]);
    if (string < 1 || string > 12 || fret > 48 || strings.some(item => item.string === string)) {
      throw new Error(`줄 번호·프렛을 확인해 주세요 (${note}).`);
    }
    strings.push({ string, fret, ...(dead && { dead }), ...(slide && { slide }), ...(hammerPull && { hammerPull }) });
  }
  if (strings.length && event.pitches.length) throw new Error('화음에는 음이름이나 줄 번호·프렛 중 한 가지를 사용해 주세요.');
  if (strings.length) event.strings = strings;
  if (pitchSlides.length) event.pitchSlides = pitchSlides;
  return event;
}

export function parseNotation(notation) {
  const measures = [];
  let beats = 4;
  let beatType = 4;
  let clef;
  let keySignature;

  for (const line of splitNotation(notation, /[|\r\n]/)) {
    let source = line.trim();
    if (!source) continue;
    const markers = {};
    try {
      while (true) {
        if (source.startsWith('{')) {
          const { key, value, length } = readAnnotation(source);
          if (key !== 'chordAt' || !Array.isArray(value)) throw new Error('마디 앞에는 코드 위치를 {chordAt:[0.5,"G"]}처럼 입력해 주세요.');
          const [offset, name] = value;
          if (!Number.isFinite(offset) || offset < 0) throw new Error('마디 내 코드 위치를 확인해 주세요.');
          (markers.chords ??= []).push({ offset, name: chordName(name) });
          source = source.slice(length).trimStart();
          continue;
        }
        const meter = /^\[(\d{1,2})\/(\d{1,2})\]/.exec(source);
        const key = /^\[key:([+-]?[0-7])\]/i.exec(source);
        const staff = /^\[(treble|bass|alto|tenor|neutral)\]/i.exec(source);
        const repeat = /^\[repeat(?::([2-9]|1\d))?\]/i.exec(source);
        const pickup = /^\[pickup\]/i.exec(source);
        if (meter) {
          beats = Number(meter[1]);
          beatType = Number(meter[2]);
          if (!beats || beats > 32 || !durations.includes(beatType)) throw new Error('박자표를 확인해 주세요.');
          source = source.slice(meter[0].length).trimStart();
        } else if (staff) {
          clef = staff[1].toLowerCase();
          source = source.slice(staff[0].length).trimStart();
        } else if (key) {
          keySignature = Number(key[1]);
          source = source.slice(key[0].length).trimStart();
        } else if (repeat) {
          if (repeat[1]) markers.repeatEnd = Number(repeat[1]);
          else markers.repeatStart = true;
          source = source.slice(repeat[0].length).trimStart();
        } else if (pickup) {
          markers.pickup = true;
          source = source.slice(pickup[0].length).trimStart();
        } else {
          break;
        }
      }
      if (markers.chords?.some(chord => chord.offset >= beats / beatType)) throw new Error('코드 위치는 마디 안에 있어야 합니다.');
      const voices = splitNotation(source, /;/).map(voice => splitNotation(voice, /\s/).filter(Boolean).map(parseEvent));
      if (voices.length > 4) throw new Error('한 마디에 성부를 최대 4개까지 입력할 수 있습니다.');
      if (voices.some(voice => voice.length > 256)) throw new Error('한 마디에 음표가 너무 많습니다.');
      measures.push({ beats, beatType, clef, keySignature, ...markers, events: voices[0], ...(voices.length > 1 && { voices }) });
    } catch (error) {
      throw new Error(`${measures.length + 1}마디. ${error.message}`);
    }
  }
  return measures;
}

function formatEvent(event) {
  const tabs = (event.strings || []).map(({ string, fret, dead, slide, hammerPull }) => {
    const mark = slideMarks[slide] || (hammerPull ? '^' : '');
    return `${string}:${dead ? 'x' : fret}${mark}`;
  });
  const pitches = (event.pitches || []).map(pitch => {
    const slide = event.pitchSlides?.find(item => item.pitch === pitch)?.slide;
    return `${pitchNames[pitch % 12]}${Math.floor(pitch / 12) - 1}${slideMarks[slide] || ''}`;
  });
  const notes = tabs.length && tabs.length >= pitches.length ? tabs : pitches;
  const body = notes.length > 1 ? `[${notes.join('+')}]` : notes[0] || 'R';
  const tuplet = event.tupletNumerator ? `t${event.tupletNumerator}:${event.tupletDenominator}` : '';
  const grace = event.grace === 'on' ? 'go' : event.grace === 'before' ? 'g' : '';
  const lyric = event.lyric ?? event.lyrics?.[0];
  const annotations = [];
  if (typeof lyric === 'string') annotations.push(`{lyric:${JSON.stringify(lyric)}}`);
  (event.lyrics || []).slice(1, 5).forEach((text, index) => {
    if (typeof text === 'string') annotations.push(`{lyric${index + 2}:${JSON.stringify(text)}}`);
  });
  if (event.chord) annotations.push(`{chord:${JSON.stringify(event.chord)}}`);
  return `${grace}${body}/${event.duration}${'.'.repeat(event.dots || 0)}${tuplet}${annotations.join('')}`;
}

export function formatNotation(measures) {
  let previousMeter = '4/4';
  let previousClef;
  let previousKey;
  return measures.map(measure => {
    const meter = `${measure.beats}/${measure.beatType}`;
    const prefixes = [];
    if (meter !== previousMeter) prefixes.push(`[${meter}]`);
    if (clefs.includes(measure.clef) && measure.clef !== previousClef) {
      prefixes.push(`[${measure.clef}]`);
      previousClef = measure.clef;
    }
    if (Number.isInteger(measure.keySignature) && measure.keySignature !== previousKey) {
      prefixes.push(`[key:${measure.keySignature}]`);
      previousKey = measure.keySignature;
    }
    if (measure.repeatStart) prefixes.push('[repeat]');
    if (measure.repeatEnd >= 2 && measure.repeatEnd <= 19) prefixes.push(`[repeat:${measure.repeatEnd}]`);
    if (measure.pickup) prefixes.push('[pickup]');
    for (const { offset, name } of measure.chords || []) prefixes.push(`{chordAt:${JSON.stringify([offset, name])}}`);
    previousMeter = meter;
    const voices = measure.voices || [measure.events];
    const formatted = voices.map(voice => voice.map(formatEvent).join(' ')).join(' ; ');
    if (formatted.trim()) return [...prefixes, formatted].join(' ');
    return [...prefixes, 'R/1'].join(' ');
  }).join('\n');
}

export function countNotes(measures) {
  return measures.reduce((sum, measure) => sum + (measure.voices || [measure.events]).flat()
    .reduce((count, event) => count + (event.strings?.length || event.pitches?.length || 0), 0), 0);
}

export function overfilledMeasures(measures) {
  return measures.flatMap((measure, index) => {
    const expected = measure.beats / measure.beatType;
    const exceeds = (measure.voices || [measure.events]).some(voice => {
      const [first] = voice;
      const fullRest = voice.length === 1 && first.duration === 1 && !first.dots && !first.tupletNumerator
        && !first.pitches?.length && !first.strings?.length;
      return !fullRest && voice.reduce((sum, event) => sum + eventLength(event), 0) > expected + 0.00001;
    });
    return exceeds ? [index + 1] : [];
  });
}
