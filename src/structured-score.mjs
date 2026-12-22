import { basename, extname } from 'node:path';
import { Environment, Settings, importer, io, model } from '@coderline/alphatab/core';
import { unzipSync, zipSync } from 'fflate';
import { SaxesParser } from 'saxes';
import { fitGpCurve } from './gp-curves.mjs';

const musicXmlExtensions = new Set(['.musicxml', '.xml', '.mxl']);
const guitarProExtensions = new Set(['.gp', '.gpx', '.gp3', '.gp4', '.gp5']);
const maximumArchiveBytes = 48 * 1024 * 1024;
const maximumArchiveEntries = 1024;
const sourceMetadata = new WeakMap();
const encoder = new TextEncoder();
const quarterTicks = 960;
const durationValues = [1, 2, 4, 8, 16, 32, 64, 128, 256];

class StructuredScoreError extends Error {}

export function structuredScoreType(filename) {
  const extension = extname(filename).toLowerCase();
  if (musicXmlExtensions.has(extension)) return 'musicxml';
  if (guitarProExtensions.has(extension)) return 'guitar-pro';
  return undefined;
}

function readArchive(bytes) {
  let total = 0;
  const entries = new Map();
  const files = unzipSync(bytes, { filter: ({ name, originalSize, size }) => {
    total += Math.max(originalSize, size);
    if (total > maximumArchiveBytes || entries.size >= maximumArchiveEntries) {
      throw new StructuredScoreError('악보 압축 파일의 내부 크기 또는 파일 수가 한도를 초과합니다.');
    }
    if (!name || entries.has(name)) throw new StructuredScoreError('악보 압축 파일의 내부 파일 이름을 확인해 주세요.');
    entries.set(name, originalSize);
    return true;
  } });
  for (const [name, size] of entries) {
    if (files[name].length !== size) throw new StructuredScoreError('악보 압축 파일의 내부 파일이 손상되었습니다.');
  }
  return files;
}

function decodeXml(bytes) {
  const [first, second] = bytes;
  let encoding;
  if ((first === 0xfe && second === 0xff) || (first === 0 && second === 0x3c)) encoding = 'utf-16be';
  else if ((first === 0xff && second === 0xfe) || (first === 0x3c && second === 0)) encoding = 'utf-16le';
  else {
    const prefix = Buffer.from(bytes.subarray(0, 512)).toString('latin1');
    encoding = /^\s*<\?xml\b[^>]*\bencoding\s*=\s*["']([^"']+)["']/i.exec(prefix)?.[1] ?? 'utf-8';
  }
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new StructuredScoreError('악보 XML의 문자 인코딩을 읽을 수 없습니다. UTF-8로 다시 저장해 주세요.');
  }
}

function encodeXml(xml) {
  return encoder.encode(xml.replace(/^(<\?xml\b[^>]*\bencoding\s*=\s*)(["'])[^"']+\2/i, '$1"UTF-8"'));
}

function readXml(xml, handlers) {
  const parser = new SaxesParser({ xmlns: true });
  for (const [event, handler] of Object.entries(handlers)) parser.on(event, value => handler(value, parser));
  parser.write(xml).close();
}

function attr(node, name) {
  return node.attributes[name]?.value;
}

function musicXmlFromArchive(bytes) {
  const entries = readArchive(bytes);
  const container = entries['META-INF/container.xml'];
  if (!container) throw new StructuredScoreError('MXL 파일에서 META-INF/container.xml을 찾을 수 없습니다.');
  const stack = [];
  let path;
  readXml(decodeXml(container), {
    opentag(node) {
      if (stack.length === 2 && stack[0] === 'container' && stack[1] === 'rootfiles' && node.local === 'rootfile') {
        path ??= attr(node, 'full-path');
      }
      stack.push(node.local);
    },
    closetag() { stack.pop(); },
  });
  if (!path || !entries[path]) throw new StructuredScoreError('MXL 파일에서 본문 MusicXML 악보를 찾을 수 없습니다.');
  return decodeXml(entries[path]);
}

function readMusicXml(xml, settings) {
  const reader = Environment.buildImporters().find(candidate => candidate.name === 'MusicXML');
  reader.init(io.ByteBuffer.fromBuffer(encodeXml(xml)), settings);
  return reader.readScore();
}

function chordPitch(step, alter = 0) {
  if (!/^[A-G]$/u.test(step) || !Number.isInteger(alter) || Math.abs(alter) > 2) return undefined;
  return step + (alter < 0 ? 'b'.repeat(-alter) : '#'.repeat(alter));
}

function musicXmlExtras(xml) {
  if (!/<(?:[\w.-]+:)?(?:harmony|creator)(?=[\s>])/u.test(xml)) return { harmonies: [] };
  const stack = [];
  const trackIds = [];
  const partDivisions = new Map();
  const harmonies = [];
  const pending = [];
  const creators = [];
  const contentTags = new Set(['note', 'harmony', 'backup', 'forward', 'attributes']);
  let track = -1;
  let bar = -1;
  let scoreTimewise = false;
  let measureTag = 'measure';
  let divisions = 1;
  let cursor = 0;
  let entry;
  let creator;
  let inMeasure = false;
  let text = '';
  const asTicks = value => Math.round(quarterTicks * value / divisions);
  const appendText = value => {
    if (entry) text += value;
    if (creator) creator.text += value;
  };
  readXml(xml, {
    opentag(node, parser) {
      const tag = node.local;
      const parent = stack.at(-1);
      if (!parent && tag === 'score-timewise') {
        scoreTimewise = true;
        measureTag = 'part';
      }
      if (tag === 'score-part' && parent === 'part-list') trackIds.push(attr(node, 'id'));
      if (tag === 'creator' && parent === 'identification' && /^(?:performer|artist)$/iu.test(attr(node, 'type') ?? '')) {
        creator = { text: '' };
      }
      if (tag === 'part' && (parent === 'score-partwise' || (scoreTimewise && parent === 'measure'))) {
        track = trackIds.indexOf(attr(node, 'id'));
        if (!scoreTimewise) bar = -1;
        divisions = partDivisions.get(track) ?? 1;
      }
      if (tag === 'measure' && (parent === 'part' || parent === 'score-timewise')) bar++;
      if (track >= 0 && tag === measureTag && parent === (scoreTimewise ? 'measure' : 'part')) {
        cursor = 0;
        inMeasure = true;
      }
      if (inMeasure && parent === measureTag && contentTags.has(tag)) {
        entry = { tag };
        if (tag === 'harmony') entry.start = xml.lastIndexOf('<', parser.position - 1);
      }
      if (tag === 'chord' && parent === 'note' && entry) entry.chord = true;
      if (tag === 'grace' && parent === 'note' && entry) entry.grace = true;
      stack.push(tag);
      text = '';
    },
    text: appendText,
    cdata: appendText,
    closetag(node, parser) {
      const tag = node.local;
      stack.pop();
      const parent = stack.at(-1);
      if (tag === 'creator' && creator) {
        if (creator.text.trim()) creators.push(creator.text.trim());
        creator = undefined;
      }
      if (!entry) {
        if (tag === measureTag) inMeasure = false;
        return;
      }
      const value = text.trim();
      if (tag === 'divisions' && parent === 'attributes' && Number(value) > 0) {
        divisions = Number(value);
        partDivisions.set(track, divisions);
      }
      if (tag === 'duration' && parent === entry.tag) entry.duration = asTicks(Number(value));
      if (tag === 'staff' && parent === entry.tag && Number.isInteger(Number(value))) entry.staff = Number(value) - 1;
      if (tag === 'offset' && parent === 'harmony') entry.offset = asTicks(Number(value));
      if (tag === 'root-step' && parent === 'root') entry.root = value;
      if (tag === 'root-alter' && parent === 'root') entry.rootAlter = Number(value);
      if (tag === 'bass-step' && parent === 'bass') entry.bass = value;
      if (tag === 'bass-alter' && parent === 'bass') entry.bassAlter = Number(value);
      if (parent !== measureTag || tag !== entry.tag) return;

      if (tag === 'harmony') {
        const harmony = {
          track, bar, cursor, staff: entry.staff, offset: entry.offset ?? 0,
          root: chordPitch(entry.root, entry.rootAlter), bass: chordPitch(entry.bass, entry.bassAlter),
          sourceXml: xml.slice(entry.start, parser.position),
        };
        pending.push(harmony);
      } else if (tag === 'note' && !entry.chord) {
        // alphaTab consumes one pending harmony on the first new beat after it is read.
        if (pending.length) {
          const [first, ...additional] = pending;
          Object.assign(first, { originalTrack: track, originalBar: bar, originalTick: cursor, originalStaff: entry.staff ?? 0 });
          if (first.bass || first.offset || first.track !== track || first.bar !== bar || first.cursor !== cursor ||
              (first.staff != null && first.staff !== first.originalStaff)) harmonies.push(first);
          harmonies.push(...additional);
        }
        pending.length = 0;
        if (!entry.grace) cursor += entry.duration ?? 0;
      } else if (tag === 'backup') cursor -= entry.duration ?? 0;
      else if (tag === 'forward') cursor += entry.duration ?? 0;
      entry = undefined;
    },
  });
  return { harmonies: harmonies.concat(pending), performer: [...new Set(creators)].join(', ') };
}

function scoreBeats(bar) {
  return bar?.voices.flatMap(voice => voice.beats) ?? [];
}

function chordRoot(chord) {
  return /^[A-G][b#]{0,2}/u.exec(chord.name.replaceAll('♭', 'b').replaceAll('♯', '#'))?.[0];
}

function readUnattachedHarmonies(harmonies, settings) {
  const unattached = harmonies.filter(harmony => harmony.originalTick == null);
  if (!unattached.length) return new Map();
  // Read each extra harmony on its own rest so alphaTab can supply the original name and frame.
  const measures = unattached.map(({ sourceXml }, index) => `<measure number="${index + 1}">${sourceXml}` +
    '<note><rest measure="yes"/><duration>4</duration><type>whole</type></note></measure>');
  const xml = '<score-partwise><part-list><score-part id="P1"><part-name>Harmony</part-name></score-part></part-list>' +
    `<part id="P1">${measures.join('')}</part></score-partwise>`;
  try {
    const bars = readMusicXml(xml, settings).tracks[0]?.staves[0]?.bars ?? [];
    return new Map(unattached.map((harmony, index) => [harmony, scoreBeats(bars[index]).find(beat => beat.chord)?.chord]));
  } catch {
    return new Map();
  }
}

function installChord(beat, chord, bass) {
  const staff = beat.voice.bar.staff;
  const replacement = new model.Chord();
  replacement.name = bass && !chord.name.replaceAll('♭', 'b').replaceAll('♯', '#').endsWith(`/${bass}`)
    ? `${chord.name}/${bass}` : chord.name;
  replacement.firstFret = chord.firstFret;
  replacement.strings = [...chord.strings];
  replacement.barreFrets = [...chord.barreFrets];
  replacement.showName = chord.showName;
  replacement.showDiagram = chord.showDiagram;
  replacement.showFingering = chord.showFingering;
  const id = replacement.uniqueId;
  if (!staff.hasChord(id)) staff.addChord(id, replacement);
  beat.chordId = id;
}

function addHarmonyVoice(bar, placements) {
  const voice = bar.voices.find(candidate => candidate.isEmpty);
  if (!voice && bar.voices.length >= 4) return false;
  const length = bar.masterBar.calculateDuration();
  const offsets = [...placements.keys()].sort((a, b) => a - b);
  const tickUnit = quarterTicks * 4 / durationValues.at(-1);
  if (!Number.isSafeInteger(length) || length <= 0 || length % tickUnit ||
      offsets.some(tick => !Number.isSafeInteger(tick) || tick >= length || tick < 0 || tick % tickUnit)) return false;

  const rests = [];
  let tick = 0;
  for (const end of [...offsets.filter(offset => offset > 0), length]) {
    while (tick < end) {
      const duration = durationValues.find(value => quarterTicks * 4 / value <= end - tick);
      rests.push({ tick, duration });
      if (rests.length > 256) return false;
      tick += quarterTicks * 4 / duration;
    }
  }

  const harmonyVoice = voice ?? new model.Voice();
  if (voice) voice.beats.length = 0;
  else bar.addVoice(harmonyVoice);
  for (const { tick: offset, duration } of rests) {
    const beat = new model.Beat();
    beat.isEmpty = false;
    beat.duration = duration;
    harmonyVoice.addBeat(beat);
    const position = placements.get(offset);
    if (position) {
      installChord(beat, position.chord, position.bass);
      if (position.original) position.original.chordId = null;
    }
  }
  return true;
}

function preserveMusicXmlHarmonies(harmonies, score, settings, metadata) {
  const extraVoices = new Map();
  const unresolved = new Map();
  const originalChords = new Set();
  const issue = ({ track, bar }) => {
    if (!unresolved.has(track)) unresolved.set(track, new Set());
    unresolved.get(track).add(bar + 1);
  };
  const unattachedChords = readUnattachedHarmonies(harmonies, settings);
  for (const harmony of harmonies) {
    const { track, bar, cursor, staff, root, bass, offset, originalTrack, originalBar, originalStaff, originalTick } = harmony;
    const staves = score.tracks[track]?.staves;
    const sourceBar = score.tracks[originalTrack]?.staves[originalStaff]?.bars[originalBar];
    const candidates = scoreBeats(sourceBar).filter(beat => !originalChords.has(beat) && beat.chord
      && beat.displayStart === originalTick && (!root || chordRoot(beat.chord) === root));
    const original = candidates.length === 1 ? candidates[0] : undefined;
    const chord = original?.chord ?? unattachedChords.get(harmony);
    if (!chord) {
      issue(harmony);
      continue;
    }
    if (original) originalChords.add(original);
    const targetBar = staves?.[staff ?? (track === originalTrack ? originalStaff : 0)]?.bars[bar];
    const targetTick = cursor + offset;
    const targets = scoreBeats(targetBar).filter(beat => !beat.isEmpty && beat.graceType === model.GraceType.None
      && beat.displayStart === targetTick);
    const target = targets.find(beat => beat.voice.index === original?.voice.index) ?? targets[0];
    if (target && (!target.chord || target === original)) {
      if (original && target !== original) original.chordId = null;
      installChord(target, chord, bass);
      continue;
    }
    if (targetBar) {
      const placements = extraVoices.get(targetBar) ?? new Map();
      if (!placements.has(targetTick)) {
        placements.set(targetTick, { original, chord, bass, harmony });
        extraVoices.set(targetBar, placements);
        continue;
      }
    }
    if (bass && original) installChord(original, chord, bass);
    issue(harmony);
  }

  const adjustedStaves = new Set();
  for (const [bar, placements] of extraVoices) {
    if (addHarmonyVoice(bar, placements)) adjustedStaves.add(bar.staff);
    else for (const position of placements.values()) {
      if (position.bass && position.original) installChord(position.original, position.chord, position.bass);
      issue(position.harmony);
    }
  }
  for (const staff of adjustedStaves) {
    const voiceCount = Math.max(...staff.bars.map(bar => bar.voices.length));
    for (const bar of staff.bars) while (bar.voices.length < voiceCount) {
      const voice = new model.Voice();
      const beat = new model.Beat();
      beat.isEmpty = true;
      voice.addBeat(beat);
      bar.addVoice(voice);
    }
  }
  if (adjustedStaves.size) score.finish(settings);
  if (unresolved.size) metadata.harmonies = unresolved;
}

function readGpLyrics(xml) {
  const stack = [];
  const trackIds = [];
  const lyrics = new Map();
  let order = [];
  let track;
  let trackLyrics;
  let line;
  let text = '';
  const append = (value) => { if (line || stack.at(-2) === 'MasterTrack') text += value; };
  readXml(xml, {
    opentag(node) {
      const tag = node.local;
      const parent = stack.at(-1);
      if (tag === 'Track' && parent === 'Tracks' && stack.at(-2) === 'GPIF') {
        track = attr(node, 'id');
        trackIds.push(track);
      }
      if (tag === 'Lyrics' && parent === 'Track' && track !== undefined) {
        trackLyrics = { dispatched: attr(node, 'dispatched') === 'true' || attr(node, 'dispatched') === '1', lines: [] };
      }
      if (tag === 'Line' && parent === 'Lyrics' && trackLyrics) line = { text: '', offset: 0 };
      if ((line && (tag === 'Text' || tag === 'Offset')) || (tag === 'Tracks' && parent === 'MasterTrack')) text = '';
      stack.push(tag);
    },
    text: append,
    cdata: append,
    closetag(node) {
      const tag = node.local;
      stack.pop();
      const parent = stack.at(-1);
      if (line && parent === 'Line') {
        if (tag === 'Text') line.text = text;
        if (tag === 'Offset') {
          const offset = Number(text.trim());
          if (Number.isSafeInteger(offset)) line.offset = offset;
        }
      }
      if (tag === 'Line' && line && trackLyrics) {
        trackLyrics.lines.push(line);
        line = undefined;
      }
      if (tag === 'Lyrics' && trackLyrics) {
        if (trackLyrics.lines.some(verse => verse.text)) lyrics.set(track, trackLyrics);
        trackLyrics = undefined;
      }
      if (tag === 'Track' && parent === 'Tracks') track = undefined;
      if (tag === 'Tracks' && parent === 'MasterTrack') order = text.trim().split(/\s+/u);
    },
  });
  return (order.length ? order : trackIds).map(id => lyrics.get(id));
}

function legacyEncodingNeeded(score) {
  const invalid = value => typeof value === 'string' && value.includes('\ufffd');
  if (['title', 'subTitle', 'artist', 'album', 'words', 'music', 'copyright', 'tab', 'instructions', 'notices']
    .some(key => invalid(score[key]))) return true;
  return score.tracks.some(track => invalid(track.name) || invalid(track.shortName) || track.staves.some(staff =>
    invalid(staff.tuningName) || [...staff.chords?.values() ?? []].some(chord => invalid(chord.name))
    || staff.bars.some(bar => bar.voices.some(voice => voice.beats.some(beat => invalid(beat.text) || beat.lyrics?.some(invalid))))));
}

function readLegacyGpLyrics(buffer, version, encoding, trackCount) {
  if (version < 4) return undefined;
  let position = 31;
  const skipTextField = () => { position += 5 + buffer[position + 4]; };
  const readInteger = () => {
    const value = buffer.readInt32LE(position);
    position += 4;
    return value;
  };
  for (let field = 0; field < (version === 4 ? 8 : 9); field++) skipTextField();
  const notices = readInteger();
  for (let index = 0; index < notices; index++) skipTextField();
  if (version === 4) position++; // Triplet feel precedes the legacy lyric section.
  const track = readInteger() - 1;
  if (track < 0 || track >= trackCount) return undefined;
  const lines = Array.from({ length: 5 }, () => {
    const offset = readInteger() - 1;
    const size = readInteger();
    const text = io.IOHelper.toString(buffer.subarray(position, position + size), encoding);
    position += size;
    return { offset, text };
  });
  if (!lines.some(line => line.text)) return undefined;
  const lyrics = [];
  lyrics[track] = { dispatched: true, lines };
  return lyrics;
}

function guitarProFromBytes(bytes, extension, settings, metadata) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (extension === '.gp') {
    const entries = readArchive(bytes);
    const scores = Object.keys(entries).filter(name => name.split('/').at(-1) === 'score.gpif');
    if (scores.length !== 1) throw new StructuredScoreError('Guitar Pro 파일에서 score.gpif 악보를 찾을 수 없습니다.');
    const xml = decodeXml(entries[scores[0]]);
    metadata.lyrics = readGpLyrics(xml);
    entries[scores[0]] = encodeXml(xml);
    // Repack the validated ZIP directory so the importer reads only entries within the bounds above.
    return importer.ScoreLoader.loadScoreFromBytes(zipSync(entries, { level: 0 }), settings);
  }
  if (extension === '.gpx') {
    if (!['BCFS', 'BCFZ'].includes(buffer.toString('ascii', 0, 4))) throw new StructuredScoreError('Guitar Pro 6 GPX 형식을 확인해 주세요.');
    return importer.ScoreLoader.loadScoreFromBytes(bytes, settings);
  }

  const version = /^FICHIER GUITAR PRO v([345])\./u.exec(buffer.toString('ascii', 1, 31));
  if (!version || extension !== `.gp${version[1]}`) throw new StructuredScoreError('Guitar Pro 3–5 파일의 버전과 확장자를 확인해 주세요.');
  settings.importer.gp3To5encoding = 'utf-8';
  let score = importer.ScoreLoader.loadScoreFromBytes(bytes, settings);
  const major = Number(version[1]);
  const readLyrics = () => readLegacyGpLyrics(buffer, major, settings.importer.gp3To5encoding, score.tracks.length);
  metadata.lyrics = readLyrics();
  if (legacyEncodingNeeded(score) || metadata.lyrics?.some(lyrics => lyrics.lines.some(line => line.text.includes('\ufffd')))) {
    settings.importer.gp3To5encoding = 'windows-1252';
    metadata.legacyEncoding = settings.importer.gp3To5encoding;
    score = importer.ScoreLoader.loadScoreFromBytes(bytes, settings);
    metadata.lyrics = readLyrics();
  }
  return score;
}

export function loadStructuredScore(bytes, filename) {
  const sourceType = structuredScoreType(filename);
  const extension = extname(filename).toLowerCase();
  if (!sourceType) throw new StructuredScoreError('MusicXML 또는 Guitar Pro 악보 형식을 선택해 주세요.');
  if (!bytes?.length) throw new StructuredScoreError('올린 악보 파일이 비어 있습니다.');

  const settings = new Settings();
  settings.importer.maxDecodingBufferSize = maximumArchiveBytes;
  const metadata = { sourceType };
  let score;
  try {
    if (sourceType === 'musicxml') {
      const xml = extension === '.mxl' ? musicXmlFromArchive(bytes) : decodeXml(bytes);
      score = readMusicXml(xml, settings);
      // MusicXML directions have visible native entries. alphaTab adds a hidden baseline when they omit an opening tempo.
      const baseline = score.masterBars[0]?.tempoAutomations.find(change => change.type === model.AutomationType.Tempo
        && change.ratioPosition === 0 && !change.isVisible);
      if (baseline) {
        metadata.syntheticOpeningTempo = true;
        baseline.value = 120;
        baseline.text = '';
      }
      const { harmonies, performer } = musicXmlExtras(xml);
      if (performer) score.artist = performer;
      preserveMusicXmlHarmonies(harmonies, score, settings, metadata);
    } else {
      score = guitarProFromBytes(bytes, extension, settings, metadata);
    }
  } catch (error) {
    if (error instanceof StructuredScoreError) throw error;
    const format = sourceType === 'musicxml' ? 'MusicXML' : 'Guitar Pro';
    throw new StructuredScoreError(`손상되었거나 지원하지 않는 ${format} 파일입니다.`, { cause: error });
  }
  if (!score.masterBars.length || !score.tracks.some(track => track.staves.some(staff => staff.bars.length))) {
    throw new StructuredScoreError('악보 파일에 읽을 수 있는 트랙과 마디가 없습니다.');
  }
  sourceMetadata.set(score, metadata);
  return score;
}

export function structuredTrackLyrics(score, sourceTrackIndex) {
  return sourceMetadata.get(score)?.lyrics?.[sourceTrackIndex];
}

export function structuredSourceKind(score) {
  return sourceMetadata.get(score)?.sourceType;
}

export function structuredSyntheticOpeningTempo(score) {
  return Boolean(sourceMetadata.get(score)?.syntheticOpeningTempo);
}

function displayText(text) {
  return text.replaceAll('\u00a0', ' ').trim();
}

export function previewStructuredScore(score, filename) {
  const metadata = sourceMetadata.get(score);
  const openingTempo = score.masterBars[0]?.tempoAutomations.find(change => change.type === model.AutomationType.Tempo
    && change.ratioPosition === 0)?.value;
  const tracks = score.tracks.map((track, sourceTrackIndex) => {
    let noteCount = 0;
    const curveBars = new Set();
    for (const staff of track.staves) for (const bar of staff.bars) {
      for (const voice of bar.voices) for (const beat of voice.beats) {
        noteCount += beat.notes.length;
        if (fitGpCurve(beat.whammyBarPoints).approximated || beat.notes.some(note => fitGpCurve(note.bendPoints).approximated)) {
          curveBars.add(bar.index + 1);
        }
      }
    }
    const harmonyBars = metadata?.harmonies?.get(sourceTrackIndex);
    const warnings = harmonyBars?.size
      ? [`MusicXML 코드의 베이스음 또는 박 위치를 일부 읽지 못했습니다 (${[...harmonyBars].join(', ')}마디).`] : [];
    if (curveBars.size) warnings.push(`복잡한 벤딩·트레몰로 암 곡선은 Guitar Pro 저장 시 단순화됩니다 (${[...curveBars].join(', ')}마디).`);
    return {
      sourceTrackIndex,
      name: displayText(track.name || track.shortName || '') || `파트 ${sourceTrackIndex + 1}`,
      instrument: track.isPercussion ? 'drums' : track.playbackInfo.program,
      bars: Math.max(0, ...track.staves.map(staff => staff.bars.length)),
      noteCount,
      warnings,
    };
  });
  const warnings = [];
  if (metadata?.legacyEncoding === 'windows-1252') {
    warnings.push('이 Guitar Pro 3–5 파일의 텍스트를 Windows-1252로 읽었습니다. 곡 정보와 가사를 확인해 주세요.');
  }
  return {
    sourceType: structuredScoreType(filename),
    title: displayText(score.title || '') || displayText(basename(filename, extname(filename))),
    artist: displayText(score.artist || ''),
    tempo: !metadata?.syntheticOpeningTempo && Number.isFinite(openingTempo) ? openingTempo : undefined,
    tracks,
    warnings,
  };
}
