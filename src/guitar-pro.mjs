import { Settings, exporter, importer, model } from '@coderline/alphatab/core';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { fitGpCurve } from './gp-curves.mjs';
import { eventLength } from './notation.mjs';
import { assignScoreIds, mergeNativeTimeline, prepareNativeScores } from './score-merge.mjs';
import { structuredTrackLyrics } from './structured-score.mjs';

const { Automation, Bar, Beat, Chord, Clef, GraceType, MasterBar, Note, Score, SlideOutType, Staff, Track, Tuning, Voice } = model;
const graceTypes = new Map([['before', GraceType.BeforeBeat], ['on', GraceType.OnBeat]]);
const slideTypes = new Map([['shift', SlideOutType.Shift], ['legato', SlideOutType.Legato]]);
const clefs = new Map([
  ['treble', Clef.G2], ['bass', Clef.F4], ['alto', Clef.C3], ['tenor', Clef.C4],
  ['neutral', Clef.Neutral], ['percussion', Clef.Neutral],
]);
const programs = new Map([
  ['guitar', 27], ['acoustic-guitar', 25], ['bass', 33], ['piano', 0], ['vocal', 53], ['drums', 0],
]);
const guitarTuning = [40, 45, 50, 55, 59, 64];
const bassTuning = [28, 33, 38, 43];
const channelPairs = [[0, 1], [2, 3], [4, 5], [6, 7], [8, 10], [11, 12], [13, 14], [15, 15]];
const durations = [1, 2, 4, 8, 16, 32, 64, 128, 256];
const restLengths = durations.map(duration => ({ duration, length: 1 / duration }));
const epsilon = 0.00001;
const lyricLineCount = 5;
const emptyTrackLyrics = {
  dispatched: true,
  lines: Array.from({ length: lyricLineCount }, () => ({ offset: 0, text: '' })),
};
let drumArticulations;

function checkedText(value = '') {
  if (/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value)) {
    throw new RangeError('Guitar Pro에서 지원하지 않는 제어 문자 또는 유니코드 문자가 있습니다.');
  }
  return value;
}

// alphaTab wraps these strings in CDATA. Split the closing sequence across two sections.
function cdataText(value) {
  return checkedText(value).replaceAll(']]>', ']]]]><![CDATA[>').replaceAll('\r', ']]>&#13;<![CDATA[');
}

function getDrumArticulations() {
  if (!drumArticulations) {
    const keys = Array.from({ length: 47 }, (_, index) => 35 + index);
    const score = importer.ScoreLoader.loadAlphaTex(String.raw`\instrument drums . :4 ${keys.join(' ')}`);
    drumArticulations = new Map(score.tracks[0].percussionArticulations.map(articulation => [articulation.id, articulation]));
  }
  return drumArticulations;
}

function addMasterBars(score, project, timeline) {
  const manual = project.parts.filter(part => !part.source);
  const count = Math.max(1, timeline.length, ...manual.map(part => part.measures.length));
  let beats = 4;
  let beatType = 4;
  let pickup;

  for (let index = 0; index < count; index++) {
    const measures = manual.map(part => part.measures[index]);
    const native = timeline[index];
    if (native) {
      const { master } = native;
      beats = master.timeSignatureNumerator;
      beatType = master.timeSignatureDenominator;
      pickup ??= native.pickup;
      for (const [partIndex, measure] of measures.entries()) {
        if (!measure) continue;
        const label = `${manual[partIndex].name || '파트'} ${index + 1}마디`;
        if (measure.pickup && !master.isAnacrusis) {
          throw new RangeError(`${label}의 못갖춘마디 표시가 원본 악보와 다릅니다.`);
        }
        if ((measure.repeatStart != null && measure.repeatStart !== master.isRepeatStart) ||
            (measure.repeatEnd != null && measure.repeatEnd !== master.repeatCount)) {
          throw new RangeError(`${label}의 반복 구조가 원본 악보와 다릅니다.`);
        }
      }
      if (master.section) {
        master.section.marker = cdataText(master.section.marker);
        master.section.text = cdataText(master.section.text);
      }
      master.previousMasterBar = master.nextMasterBar = null;
      score.addMasterBar(master);
      continue;
    }
    const meter = measures.find(measure => measure?.beats != null && measure.beatType != null);
    if (meter) ({ beats, beatType } = meter);

    const bar = new MasterBar();
    bar.timeSignatureNumerator = beats;
    bar.timeSignatureDenominator = beatType;
    bar.isRepeatStart = measures.find(measure => measure?.repeatStart != null)?.repeatStart ?? false;
    bar.repeatCount = measures.find(measure => measure?.repeatEnd != null)?.repeatEnd ?? 0;
    if (measures.some(measure => measure?.pickup)) {
      if (index !== 0) throw new RangeError('못갖춘마디는 첫 마디에서만 사용할 수 있습니다.');
      pickup = findPickup(measures, beats / beatType);
      bar.isAnacrusis = true;
    }
    if (index === 0) bar.tempoAutomations.push(Automation.buildTempoAutomation(false, 0, project.tempo ?? 120, 2));
    score.addMasterBar(bar);
  }
  return pickup;
}

function voicesIn(measure) {
  return measure?.voices?.length ? measure.voices : [measure?.events ?? []];
}

function hasTab(event) {
  return event.strings?.length > 0 && event.strings.length >= (event.pitches?.length ?? 0);
}

function hasNotes(event) {
  return hasTab(event) || event.pitches?.length > 0;
}

function voiceLength(events) {
  return events.reduce((total, event) => total + eventLength(event), 0);
}

function restsForLength(length) {
  const rests = [];
  for (const rest of restLengths) {
    while (rest.length <= length + epsilon) {
      rests.push({ duration: rest.duration, pitches: [] });
      length -= rest.length;
    }
  }
  return Math.abs(length) <= epsilon ? rests : null;
}

function isWholeRest(events) {
  const [first] = events;
  return events.length === 1 && first.duration === 1 && !first.dots && !first.tupletNumerator && !first.grace && !hasNotes(first);
}

function placeChordInVoice(events, change, length, canSplitRest) {
  const { offset, name } = change;
  const wholeRest = isWholeRest(events);
  let elapsed = 0;
  for (const [index, event] of events.entries()) {
    if (event.grace) continue;
    const end = wholeRest ? length : elapsed + eventLength(event);
    if (Math.abs(offset - elapsed) <= epsilon && (!event.chord || event.chord === name)) {
      events[index] = { ...event, chord: name };
      return true;
    }
    if (canSplitRest && !hasNotes(event) && offset > elapsed + epsilon && offset < end - epsilon) {
      const before = restsForLength(offset - elapsed);
      const after = restsForLength(end - offset);
      if (before?.length && after?.length) {
        for (const key of ['chord', 'lyric', 'lyrics']) if (event[key] != null) before[0][key] = event[key];
        after[0].chord = name;
        events.splice(index, 1, ...before, ...after);
        return true;
      }
    }
    elapsed = end;
  }
  if (!canSplitRest || offset < elapsed - epsilon) return false;
  const before = restsForLength(offset - elapsed);
  const after = restsForLength(length - offset);
  if (!before || !after?.length) return false;
  after[0].chord = name;
  events.push(...before, ...after);
  return true;
}

function voicesWithChords(measure, length, label) {
  const voices = voicesIn(measure);
  if (!measure?.chords?.length) return voices;
  const editableVoices = voices.map(events => events.slice());
  const pending = [];

  for (const change of measure.chords.toSorted((a, b) => a.offset - b.offset)) {
    if (!Number.isFinite(change.offset) || change.offset < 0 || change.offset >= length - epsilon) {
      throw new RangeError(`${label}의 코드 위치가 마디 범위를 벗어났습니다.`);
    }
    if (editableVoices.some(events => placeChordInVoice(events, change, length, false))) continue;
    if (placeChordInVoice(editableVoices[0], change, length, true)) continue;
    pending.push(change);
  }

  if (pending.length) {
    const emptyVoice = editableVoices.findIndex((events, index) => index > 0 && !events.length);
    const rests = restsForLength(length);
    if (!rests || (emptyVoice < 0 && editableVoices.length >= 4) ||
        pending.some(change => !placeChordInVoice(rests, change, length, true))) {
      throw new RangeError(`${label}의 코드 위치를 음가에 맞게 배치할 수 없습니다.`);
    }
    editableVoices[emptyVoice < 0 ? editableVoices.length : emptyVoice] = rests;
  }

  return editableVoices;
}

function findPickup(measures, meterLength) {
  let longest = { length: 0, events: [] };
  for (const voice of measures.flatMap(voicesIn)) {
    const events = voice.filter(event => !event.grace);
    if (!events.some(hasNotes)) continue;
    const length = voiceLength(events);
    if (length > longest.length) longest = { length, events };
  }
  if (!longest.length || longest.length >= meterLength - epsilon) {
    throw new RangeError('첫 마디의 못갖춘마디에는 박자표보다 짧은 음표 성부가 필요합니다.');
  }
  return longest;
}

function usesTab(part) {
  return part.measures.some(measure => voicesIn(measure).some(voice => voice.some(hasTab)));
}

function addRest(voice, { duration, dots, tupletNumerator, tupletDenominator }) {
  const rest = new Beat();
  rest.duration = duration;
  rest.dots = dots ?? 0;
  if (tupletNumerator && tupletDenominator) {
    rest.tupletNumerator = tupletNumerator;
    rest.tupletDenominator = tupletDenominator;
  }
  voice.addBeat(rest);
}

function addPlaceholder(voice) {
  const beat = new Beat();
  beat.isEmpty = true;
  voice.addBeat(beat);
}

function equalizeVoices(staff) {
  const count = Math.max(...staff.bars.map(bar => bar.voices.length));
  for (const bar of staff.bars) {
    while (bar.voices.length < count) {
      const voice = new Voice();
      bar.addVoice(voice);
      addPlaceholder(voice);
    }
  }
}

function padVoice(voice, events, length, pickup) {
  // A whole rest by itself occupies the measure regardless of its meter.
  if (!events.length) return addRest(voice, { duration: 1 });
  const [firstBeat] = voice.beats;
  if (voice.beats.length === 1 && firstBeat.isFullBarRest && !firstBeat.dots && !firstBeat.hasTuplet) return;

  let remaining = length - voiceLength(events);
  if (remaining < -epsilon) {
    const limit = pickup ? '못갖춘마디 길이' : '박자표';
    throw new RangeError(`${voice.bar.staff.track.name} ${voice.bar.index + 1}마디의 음가 합계가 ${limit}를 초과합니다.`);
  }
  if (remaining <= epsilon) return;

  const tuplets = [...events, ...(pickup?.events ?? [])]
    .filter(event => !event.grace && event.tupletNumerator && event.tupletDenominator);
  const options = [...restLengths, ...tuplets.map(rest => ({ ...rest, length: eventLength(rest) }))]
    .sort((a, b) => b.length - a.length);
  let next = options.find(rest => rest.length <= remaining + epsilon);
  while (next) {
    addRest(voice, next);
    remaining -= next.length;
    next = options.find(rest => rest.length <= remaining + epsilon);
  }
}

function addBeat(voice, event, annotations) {
  const beat = new Beat();
  beat.duration = event.duration;
  beat.dots = event.dots ?? 0;
  beat.graceType = graceTypes.get(event.grace) ?? GraceType.None;
  if (event.tupletNumerator && event.tupletDenominator) {
    beat.tupletNumerator = event.tupletNumerator;
    beat.tupletDenominator = event.tupletDenominator;
  }
  voice.addBeat(beat);

  const { track, tuning, isPercussion } = voice.bar.staff;
  if (isPercussion && event.strings?.length) {
    throw new RangeError(`${track.name} ${voice.bar.index + 1}마디의 드럼 음은 줄 번호 대신 MIDI 음으로 입력해 주세요.`);
  }
  if (!isPercussion && hasTab(event)) {
    for (const { string, fret, slide, hammerPull, dead } of event.strings) {
      if (!Number.isInteger(string) || string < 1 || string > tuning.length || !Number.isInteger(fret) || fret < 0 || fret > 48) {
        throw new RangeError(`${track.name} ${voice.bar.index + 1}마디의 줄 번호와 프렛을 조율에 맞게 입력해 주세요.`);
      }
      if (tuning[string - 1] + fret + voice.bar.staff.capo > 127) {
        throw new RangeError(`${track.name} ${voice.bar.index + 1}마디의 조율, 프렛, 카포를 합한 음높이가 MIDI 범위를 넘습니다.`);
      }
      const note = new Note();
      note.string = tuning.length - string + 1;
      note.fret = fret;
      note.isDead = dead === true;
      note.slideOutType = slideTypes.get(slide) ?? SlideOutType.None;
      note.isHammerPullOrigin = hammerPull === true;
      beat.addNote(note);
    }
  } else {
    for (const pitch of event.pitches ?? []) {
      const note = new Note();
      if (isPercussion) {
        const articulation = getDrumArticulations().get(pitch);
        if (!articulation) {
          throw new RangeError(`${track.name} ${voice.bar.index + 1}마디의 드럼 MIDI 음은 35–81 범위여야 합니다.`);
        }
        note.percussionArticulation = track.getOrRegisterPercussionArticulation(articulation);
      } else {
        note.octave = Math.floor(pitch / 12);
        note.tone = pitch % 12;
        const slide = event.pitchSlides?.find(item => item.pitch === pitch)?.slide ?? event.slide;
        note.slideOutType = slideTypes.get(slide) ?? SlideOutType.None;
        if (note.slideOutType !== SlideOutType.None) annotations.pitchSlides.push(note);
      }
      beat.addNote(note);
    }
  }

  if (event.chord) {
    const name = checkedText(event.chord);
    let id = annotations.chords.get(name);
    if (id === undefined) {
      id = String(annotations.chords.size);
      const chord = new Chord();
      chord.name = name;
      chord.showDiagram = false;
      chord.showFingering = false;
      voice.bar.staff.addChord(id, chord);
      annotations.chords.set(name, id);
    }
    beat.chordId = id;
  }

  const lines = event.lyrics?.slice(0, lyricLineCount) ?? [];
  const word = !event.grace && !beat.isRest && voice.index === 0 ? annotations.words.next().value : undefined;
  const firstLine = event.lyric ?? lines[0] ?? word;
  if (firstLine != null) lines[0] = firstLine;
  if (lines.some(line => line)) beat.lyrics = Array.from(lines, line => checkedText(line ?? ''));
}

function nextSoundedBeat(beat) {
  const { index: voiceIndex, bar } = beat.voice;
  const { bars } = bar.staff;
  for (let index = bar.index; index < bars.length && index <= bar.index + 3; index++) {
    const start = index === bar.index ? beat.index + 1 : 0;
    const next = bars[index].voices[voiceIndex]?.beats.slice(start).find(candidate => !candidate.isRest);
    if (next) return next;
  }
  return undefined;
}

function canFret(note, string, fret) {
  const occupied = note.beat.getNoteOnString(string);
  return fret >= 0 && fret <= 48 && (!note.isStringed || note.string === string) && (!occupied || occupied === note);
}

function placeSlide(source, target, staff) {
  for (const [index, pitch] of staff.tuning.entries()) {
    const string = staff.tuning.length - index;
    const open = pitch + staff.capo - staff.transpositionPitch;
    const sourceFret = source.realValueWithoutHarmonic - open;
    const targetFret = target.realValueWithoutHarmonic - open;
    if (!canFret(source, string, sourceFret) || !canFret(target, string, targetFret)) continue;

    source.string = target.string = string;
    source.fret = sourceFret;
    target.fret = targetFret;
    source.beat.noteStringLookup.set(string, source);
    target.beat.noteStringLookup.set(string, target);
    source.slideTarget = target;
    target.slideOrigin = source;
    return true;
  }
  return false;
}

function linkPitchSlides(staff, sources, defaultTuning) {
  if (!sources.length) return;
  // Guitar Pro resolves connected slides on the same string. Keep pitch-only staves displayed as notation.
  if (!staff.tuning.length) staff.stringTuning = new Tuning('', defaultTuning.slice().reverse());
  for (const source of sources) {
    const startPitch = source.realValue;
    const targets = nextSoundedBeat(source.beat)?.notes.filter(note => !note.slideOrigin)
      .toSorted((a, b) => Math.abs(a.realValue - startPitch) - Math.abs(b.realValue - startPitch));
    if (!targets?.some(target => placeSlide(source, target, staff))) {
      throw new RangeError(`${staff.track.name} ${source.beat.voice.bar.index + 1}마디의 슬라이드를 같은 줄의 다음 음표에 연결할 수 없습니다.`);
    }
  }
}

function hasAlignedLyrics(part) {
  return part.lyricMode === 'aligned' || part.measures.some(measure => voicesIn(measure).some(voice =>
    voice.some(event => event.lyric != null || event.lyrics != null)));
}

function prepareLyrics(staff, rawLyrics, align) {
  const beats = staff.bars.flatMap(bar => bar.voices.flatMap(voice => voice.beats));
  const usedBeats = beats.filter(beat => beat.lyrics?.some(Boolean));
  if (!usedBeats.length && !rawLyrics) return emptyTrackLyrics;

  if (!usedBeats.length && align) {
    // Even a blank beat marks the dispatcher as authoritative to readers that use the inline lyrics.
    beats[0].lyrics = Array(lyricLineCount).fill('');
  }
  const mainNotes = beats.filter(beat => beat.voice.index === 0 && !beat.isRest);
  const lines = Array.from({ length: lyricLineCount }, (_, index) => {
    const first = usedBeats.find(beat => beat.lyrics[index]);
    const offset = first?.voice.bar.index ?? 0;
    if (index === 0 && rawLyrics) return { offset, text: rawLyrics };
    if (!first) return { offset, text: '' };

    const last = mainNotes.findLastIndex(beat => beat.lyrics?.[index]);
    const start = mainNotes.findIndex(beat => beat.voice.bar.index >= offset);
    const text = start < 0 || last < start
      ? usedBeats.map(beat => beat.lyrics[index]).filter(Boolean).join(' ')
      : mainNotes.slice(start, last + 1).map(beat => (beat.lyrics?.[index] ?? '').replaceAll(' ', '+')).join(' ');
    return { offset, text };
  });
  for (const beat of usedBeats) {
    beat.lyrics = Array.from({ length: lyricLineCount }, (_, index) => cdataText(beat.lyrics[index] ?? ''));
  }
  return { dispatched: usedBeats.length > 0 || align, lines };
}

function preserveNativeNoteEffects(note, staff) {
  const origin = note.beat;
  const end = note.slurDestination?.beat;
  // Guitar Pro writes legato on successive beats in the same voice.
  if (end && end.voice.bar.staff === staff && end.voice.index === origin.voice.index && origin.isBefore(end)) {
    for (let beat = origin; beat && beat !== end; beat = beat.nextBeat) beat.isLegatoOrigin = true;
  }

  const target = note.slideTarget;
  const program = staff.track.playbackInfo.program;
  if (!target || target.beat.voice.bar.staff !== staff || (note.isStringed && target.isStringed) || program < 24 || program > 39) return;
  if (!staff.tuning.length) staff.stringTuning = new Tuning('', (program >= 32 ? bassTuning : guitarTuning).slice().reverse());
  placeSlide(note, target, staff);
}

function addNativeTrack(score, track, part, { port, channels, pickup }) {
  const label = part.name || track.name || `Track ${score.tracks.length + 1}`;
  const shortName = part.name && part.name !== track.name ? '' : track.shortName;
  track.name = cdataText(label);
  track.shortName = cdataText(shortName && shortName.isWellFormed() ? shortName : Array.from(label).slice(0, 10).join(''));
  track.isVisibleOnMultiTrack = true;
  track.playbackInfo.port = port;
  [track.playbackInfo.primaryChannel, track.playbackInfo.secondaryChannel] = channels;
  score.addTrack(track);

  let lyrics;
  for (const staff of track.staves) {
    if (staff.tuningName) staff.stringTuning.name = cdataText(staff.tuningName);
    for (let index = staff.bars.length; index < score.masterBars.length; index++) {
      const bar = new Bar();
      const previous = staff.bars.at(-1);
      bar.clef = previous?.clef ?? (staff.isPercussion ? Clef.Neutral : Clef.G2);
      bar.clefOttava = previous?.clefOttava ?? bar.clefOttava;
      bar.keySignature = previous?.keySignature ?? bar.keySignature;
      bar.keySignatureType = previous?.keySignatureType ?? bar.keySignatureType;
      staff.addBar(bar);
      const voice = new Voice();
      bar.addVoice(voice);
      const rests = score.masterBars[index].isAnacrusis ? pickup.events : [{ duration: 1 }];
      for (const rest of rests) addRest(voice, rest);
    }
    equalizeVoices(staff);
    for (const bar of staff.bars) for (const voice of bar.voices) for (const beat of voice.beats) {
      if (beat.text) beat.text = cdataText(beat.text);
      beat.whammyBarPoints = fitGpCurve(beat.whammyBarPoints).points;
      for (const note of beat.notes) {
        note.bendPoints = fitGpCurve(note.bendPoints).points;
        preserveNativeNoteEffects(note, staff);
      }
    }
    const staffLyrics = prepareLyrics(staff);
    if (!lyrics || (lyrics === emptyTrackLyrics && staffLyrics !== emptyTrackLyrics)) lyrics = staffLyrics;
  }
  return { lyrics: structuredTrackLyrics(part.source.score, part.source.trackIndex) ?? lyrics };
}

function addTrack(score, part, { port, channels, pickup }) {
  const track = new Track();
  const label = part.name || `Track ${score.tracks.length + 1}`;
  track.name = cdataText(label);
  track.shortName = cdataText(Array.from(label).slice(0, 10).join(''));
  track.isVisibleOnMultiTrack = true;
  const percussion = part.instrument === 'drums';
  const program = Number.isInteger(part.instrument) ? part.instrument : programs.get(part.instrument) ?? 27;
  track.playbackInfo.program = program;
  track.playbackInfo.port = port;
  [track.playbackInfo.primaryChannel, track.playbackInfo.secondaryChannel] = channels;
  score.addTrack(track);

  const staff = new Staff();
  staff.isPercussion = percussion;
  staff.showTablature = !percussion && usesTab(part);
  staff.showStandardNotation = true;
  staff.capo = part.capo ?? 0;
  const bass = program >= 32 && program <= 39;
  const defaultTuning = bass ? bassTuning : guitarTuning;
  if (!percussion && (staff.showTablature || part.tuning?.length)) {
    staff.stringTuning = new Tuning('', (part.tuning?.length ? part.tuning : defaultTuning).slice().reverse());
  }
  if (!percussion && program >= 24 && program <= 39) staff.displayTranspositionPitch = -12;
  track.addStaff(staff);

  let clef = percussion ? Clef.Neutral : bass ? Clef.F4 : Clef.G2;
  let keySignature = 0;
  const align = hasAlignedLyrics(part) || part.lyricMode === 'text-only';
  const annotations = {
    words: (align ? [] : part.lyrics?.match(/\S+/gu) ?? []).values(),
    pitchSlides: [],
    chords: new Map(),
  };
  for (const master of score.masterBars) {
    const measure = part.measures[master.index];
    if (measure?.beats != null && measure.beatType != null &&
        (measure.beats !== master.timeSignatureNumerator || measure.beatType !== master.timeSignatureDenominator)) {
      throw new RangeError(`${label} ${master.index + 1}마디의 박자표가 다른 파트와 다릅니다.`);
    }

    const bar = new Bar();
    clef = percussion ? Clef.Neutral : clefs.get(measure?.clef) ?? clef;
    keySignature = measure?.keySignature ?? keySignature;
    bar.clef = clef;
    bar.keySignature = keySignature;
    staff.addBar(bar);

    const barPickup = master.isAnacrusis ? pickup : undefined;
    const length = barPickup?.length ?? master.timeSignatureNumerator / master.timeSignatureDenominator;
    const measureLabel = `${label} ${master.index + 1}마디`;
    const voices = voicesWithChords(measure, length, measureLabel);
    for (const [index, events] of voices.entries()) {
      const voice = new Voice();
      bar.addVoice(voice);
      if (index > 0 && !events.length) {
        addPlaceholder(voice);
        continue;
      }
      if (events.at(-1)?.grace) {
        throw new RangeError(`${measureLabel}의 꾸밈음 뒤에 본음을 입력해 주세요.`);
      }
      if (master.isAnacrusis && !events.some(event => !event.grace && (hasNotes(event) || event.chord || event.lyric || event.lyrics))) {
        for (const event of pickup.events) addRest(voice, event);
        continue;
      }
      for (const event of events) addBeat(voice, event, annotations);
      padVoice(voice, events, length, barPickup);
    }
  }
  equalizeVoices(staff);
  linkPitchSlides(staff, annotations.pitchSlides, defaultTuning);
  return { chords: annotations.chords, lyrics: prepareLyrics(staff, part.lyrics, align) };
}

function xmlAttribute(value) {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('\r', '&#13;').replaceAll('\n', '&#10;').replaceAll('\t', '&#9;');
}

const chordDegrees = new Map([
  ['', ['Major Third', 'Perfect Fifth']],
  ['m', ['Minor Third', 'Perfect Fifth']],
  ['6', ['Major Third', 'Perfect Fifth', 'Major Sixth']],
  ['m6', ['Minor Third', 'Perfect Fifth', 'Major Sixth']],
  ['7', ['Major Third', 'Perfect Fifth', 'Minor Seventh']],
  ['m7', ['Minor Third', 'Perfect Fifth', 'Minor Seventh']],
  ['maj7', ['Major Third', 'Perfect Fifth', 'Major Seventh']],
  ['mMaj7', ['Minor Third', 'Perfect Fifth', 'Major Seventh']],
  ['m7b5', ['Minor Third', 'Diminished Fifth', 'Minor Seventh']],
  ['dim', ['Minor Third', 'Diminished Fifth']],
  ['dim7', ['Minor Third', 'Diminished Fifth', 'Diminished Seventh']],
  ['aug', ['Major Third', 'Augmented Fifth']],
  ['sus2', ['Major Second', 'Perfect Fifth']],
  ['sus4', ['Perfect Fourth', 'Perfect Fifth']],
  ['add9', ['Major Third', 'Perfect Fifth', 'Major Ninth']],
  ['9', ['Major Third', 'Perfect Fifth', 'Minor Seventh', 'Major Ninth']],
  ['m9', ['Minor Third', 'Perfect Fifth', 'Minor Seventh', 'Major Ninth']],
]);
const accidentals = new Map([['#', 'Sharp'], ['♯', 'Sharp'], ['b', 'Flat'], ['♭', 'Flat']]);

function chordDefinition(name) {
  const notes = /^([A-G])([#♯b♭]?)(.*?)(?:\/([A-G])([#♯b♭]?))?$/u.exec(name);
  const bassOnly = /^\/([A-G])([#♯b♭]?)$/u.exec(name);
  if (!notes && !bassOnly) return '';
  const [, root, accidental, quality, bass = root, bassAccidental = accidental] = notes ?? bassOnly;
  const canonicalQuality = quality?.replace(/^M(?=\d|$)|^Δ/u, 'maj').replace(/^maj$/u, '').replaceAll('♭', 'b');
  const degrees = (chordDegrees.get(canonicalQuality) ?? []).map(degree => {
    const [alteration, interval] = degree.split(' ');
    return `<Degree interval="${interval}" alteration="${alteration}" omitted="false"/>`;
  }).join('');
  return `<Chord><KeyNote step="${root}" accidental="${accidentals.get(accidental) ?? 'Natural'}"/><BassNote step="${bass}" accidental="${accidentals.get(bassAccidental) ?? 'Natural'}"/>${degrees}</Chord>`;
}

function chordCollection(chords) {
  const items = Array.from(chords, ([name, id]) => `<Item id="${id}" name="${xmlAttribute(name)}">${chordDefinition(name)}</Item>`);
  return `<Property name="ChordCollection"><Items>${items.join('')}</Items></Property><Property name="ChordWorkingSet"><Items/></Property>`;
}

function normalizeGpArchive(bytes, tracks, timeline) {
  const entries = unzipSync(bytes);
  const filename = 'Content/score.gpif';
  let bar = 0;
  const xml = strFromU8(entries[filename]).replace(/<!\[CDATA\[[\s\S]*?\]\]>|<MasterBar>\s*<Key>\s*<AccidentalCount>[-\d]+<\/AccidentalCount>\s*<Mode>[^<]+<\/Mode>/gu,
    tag => {
      if (!tag.startsWith('<MasterBar>')) return tag;
      const key = timeline[bar++]?.key;
      if (!key?.mode) return tag;
      return tag.replace(/<AccidentalCount>[-\d]+<\/AccidentalCount>/u, `<AccidentalCount>${key.fifths}</AccidentalCount>`)
        .replace(/<Mode>[^<]+<\/Mode>/u, `<Mode>${key.mode}</Mode>`);
    });
  // Skip CDATA and comments so tag-shaped lyric text remains ordinary text.
  const tags = /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<MultiVoice>[^<]*<\/MultiVoice>|<Property name="(DiagramCollection|DiagramWorkingSet)"><Items>[\s\S]*?<\/Items><\/Property>|<(Title|SubTitle|Artist|Album|Words|Music|WordsAndMusic|Copyright|Tabber|Instructions|Notices|FirstPageHeader|FirstPageFooter|PageHeader|PageFooter|ScoreSystemsLayout|SystemsLayout)>(?:<!\[CDATA\[\]\]>)?<\/\2>|<Line\/>|<\/?(?:Track|Lyrics)(?=[\s/>])[^>]*>/g;
  const chunks = [];
  let track = -1;
  let start = -1;
  let cursor = 0;

  for (const match of xml.matchAll(tags)) {
    const [tag, diagramProperty, emptyField] = match;
    if (tag.startsWith('<Track ')) {
      track = Number(/\bid="(\d+)"/.exec(tag)?.[1] ?? -1);
    } else if (tag === '</Track>') {
      track = -1;
    } else if (tag.startsWith('<MultiVoice>')) {
      // Guitar Pro 8 stores a numeric default voice; alphaTab writes the legacy `1>` value.
      chunks.push(xml.slice(cursor, match.index), '<MultiVoice>0</MultiVoice>');
      cursor = match.index + tag.length;
    } else if (emptyField) {
      chunks.push(xml.slice(cursor, match.index), `<${emptyField}/>`);
      cursor = match.index + tag.length;
    } else if (track < 0 && tag === '<Line/>') {
      chunks.push(xml.slice(cursor, match.index), '<Line><![CDATA[]]></Line>');
      cursor = match.index + tag.length;
    } else if (diagramProperty && tracks[track]?.chords?.size) {
      const collection = diagramProperty === 'DiagramCollection' ? chordCollection(tracks[track].chords) : '';
      chunks.push(xml.slice(cursor, match.index), collection, `<Property name="${diagramProperty}"><Items/></Property>`);
      cursor = match.index + tag.length;
    } else if (tracks[track]?.lyrics) {
      if (tag.startsWith('<Lyrics')) start = match.index;
      if (tag === '</Lyrics>' || (tag.startsWith('<Lyrics') && tag.endsWith('/>'))) {
        const { dispatched, lines } = tracks[track].lyrics;
        const verses = lines.map(({ offset, text }) => `<Line><Text><![CDATA[${cdataText(text)}]]></Text><Offset>${offset}</Offset></Line>`);
        chunks.push(xml.slice(cursor, start),
          `<Lyrics dispatched="${dispatched}">${verses.join('')}</Lyrics>`);
        cursor = match.index + tag.length;
        start = -1;
      }
    }
  }

  chunks.push(xml.slice(cursor));
  entries[filename] = strToU8(chunks.join(''));
  return zipSync(Object.fromEntries(Object.entries(entries).map(([name, data]) => {
    if (name.endsWith('/')) return [name, [data, { level: 0, attrs: 0x10 }]];
    if (name === 'VERSION') return [name, [data, { level: 0 }]];
    return [name, data];
  })));
}

export function exportGuitarPro(project) {
  if (!project.parts.length) throw new RangeError('내보낼 파트를 추가해 주세요.');
  if (project.parts.some(part => part.instrument === 'drums')) getDrumArticulations();
  Score.resetIds();
  const settings = new Settings();
  const { nativeTracks, sources } = prepareNativeScores(project.parts, settings);
  const timeline = mergeNativeTimeline(sources, project.tempo);
  const score = new Score();
  score.title = cdataText(project.title);
  score.artist = cdataText(project.artist);
  const pickup = addMasterBars(score, project, timeline);

  const tracks = [];
  let pitched = 0;
  let percussion = 0;
  for (const [index, part] of project.parts.entries()) {
    const native = nativeTracks[index];
    let port;
    let channels;
    if (native?.isPercussion || part.instrument === 'drums') {
      port = percussion++;
      channels = [9, 9];
    } else {
      // Channel 9 is reserved for drums in General MIDI.
      port = Math.floor(pitched / channelPairs.length);
      channels = channelPairs[pitched % channelPairs.length];
      pitched++;
    }
    const options = { port, channels, pickup };
    tracks.push(native ? addNativeTrack(score, native, part, options) : addTrack(score, part, options));
  }

  score.finish(settings);
  if (sources.length) assignScoreIds(score);
  const bytes = new exporter.Gp7Exporter().export(score, settings);
  return normalizeGpArchive(bytes, tracks, timeline);
}
