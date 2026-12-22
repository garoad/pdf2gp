import { model } from '@coderline/alphatab/core';
import { eventLength } from './notation.mjs';
import { structuredSourceKind, structuredSyntheticOpeningTempo } from './structured-score.mjs';

const { Automation, GraceType, JsonConverter } = model;

export function prepareNativeScores(parts, settings) {
  const sources = new Map();
  const nativeTracks = parts.map(part => {
    if (!part.source) return undefined;
    const { score, trackIndex } = part.source;
    if (!score?.tracks?.[trackIndex]?.staves.length || !score.masterBars.length) {
      throw new RangeError(`${part.name || '원본 악보'}의 파트를 찾지 못했습니다.`);
    }
    let source = sources.get(score);
    if (!source) {
      const serialized = JsonConverter.scoreToJsObject(score);
      const clone = () => JsonConverter.jsObjectToScore(structuredClone(serialized), settings);
      source = {
        clone,
        score: clone(),
        selected: new Map(),
        label: part.name || score.tracks[trackIndex].name || '원본 파트',
        kind: structuredSourceKind(score),
        syntheticOpeningTempo: structuredSyntheticOpeningTempo(score),
      };
      sources.set(score, source);
    }
    const track = source.selected.has(trackIndex) ? source.clone().tracks[trackIndex] : source.score.tracks[trackIndex];
    source.selected.set(trackIndex, track);
    return track;
  });
  return { nativeTracks, sources: [...sources.values()] };
}

function pickupRhythm(score, index) {
  let longest = { length: 0, events: [] };
  for (const track of score.tracks) for (const staff of track.staves) {
    for (const voice of staff.bars[index]?.voices ?? []) {
      const events = voice.beats.filter(beat => beat.graceType === GraceType.None && !beat.isEmpty && !beat.isFullBarRest)
        .map(({ duration, dots, tupletNumerator, tupletDenominator }) => ({
          duration,
          dots,
          ...(tupletNumerator > 0 && tupletDenominator > 0 && { tupletNumerator, tupletDenominator }),
        }));
      const length = events.reduce((total, event) => total + eventLength(event), 0);
      if (length > longest.length) longest = { length, events };
    }
  }
  return longest;
}

function mergeTempoAutomations(sources, index, openingTempo) {
  const changes = new Map();
  let fallback;
  for (const source of sources) for (const automation of source.score.masterBars[index].tempoAutomations) {
    const position = Math.round(automation.ratioPosition * 1e6);
    if (index === 0 && position === 0 && source.syntheticOpeningTempo && !automation.isVisible) {
      fallback ??= automation;
      continue;
    }
    const override = index === 0 && position === 0 && openingTempo != null;
    if (override) automation.value = openingTempo;
    const previous = changes.get(position);
    if (!previous) changes.set(position, automation);
    else if (!override && (previous.value !== automation.value || previous.isLinear !== automation.isLinear)) {
      throw new RangeError(`${source.label} ${index + 1}마디의 템포가 다른 원본 파트와 다릅니다.`);
    } else if (!previous.text && automation.text) previous.text = automation.text;
  }
  if (index === 0 && !changes.has(0)) {
    if (openingTempo != null) changes.set(0, Automation.buildTempoAutomation(false, 0, openingTempo, 2));
    else if (fallback) changes.set(0, fallback);
  }
  return [...changes.values()].sort((a, b) => a.ratioPosition - b.ratioPosition);
}

function repeatStructure(bar) {
  return `${bar.isRepeatStart}/${bar.repeatCount}/${bar.alternateEndings}/${[...bar.directions ?? []].sort((a, b) => a - b)}`;
}

function concertKey(source, index) {
  const staves = [...source.selected.values(), ...source.score.tracks].flatMap(track => track.staves)
    .filter(staff => !staff.isPercussion && staff.bars[index]);
  const staff = staves.find(item => item.displayTranspositionPitch % 12 === 0) ?? staves[0];
  if (!staff) return undefined;
  const { keySignature, keySignatureType } = staff.bars[index];
  const direction = source.kind === 'musicxml' ? 1 : -1;
  const semitones = direction * (staff.displayTranspositionPitch % 12);
  let fifths = keySignature;
  if (semitones) {
    fifths = ((keySignature + 7 * semitones) % 12 + 12) % 12;
    if (fifths > 6 || (fifths === 6 && keySignature < 0)) fifths -= 12;
  }
  return { fifths, mode: model.KeySignatureType[keySignatureType] };
}

export function mergeNativeTimeline(sources, openingTempo) {
  const count = Math.max(0, ...sources.map(source => source.score.masterBars.length));
  const timeline = [];
  for (let index = 0; index < count; index++) {
    const active = sources.filter(source => source.score.masterBars[index]);
    const [first] = active;
    const master = first.score.masterBars[index];
    const label = `${index + 1}마디`;
    const pickup = master.isAnacrusis ? pickupRhythm(first.score, index) : undefined;
    if (pickup && index > 0) throw new RangeError(`${label}의 못갖춘마디는 Guitar Pro 파일의 첫 마디에서만 사용할 수 있습니다.`);
    if (pickup && !pickup.length) throw new RangeError(`${label}의 못갖춘마디 음가를 읽을 수 없습니다.`);

    for (const source of active.slice(1)) {
      const bar = source.score.masterBars[index];
      const conflict = detail => new RangeError(`${source.label} ${label}의 ${detail} 다른 원본 파트와 다릅니다.`);
      if (bar.timeSignatureNumerator !== master.timeSignatureNumerator || bar.timeSignatureDenominator !== master.timeSignatureDenominator ||
          bar.isFreeTime !== master.isFreeTime || bar.tripletFeel !== master.tripletFeel) throw conflict('박자가');
      if (bar.isAnacrusis !== master.isAnacrusis || (pickup && Math.abs(pickupRhythm(source.score, index).length - pickup.length) > 0.00001)) {
        throw conflict('못갖춘마디 음가가');
      }
      if (repeatStructure(bar) !== repeatStructure(master)) throw conflict('반복 구조가');
      master.section ??= bar.section;
      if (master.section && bar.section) {
        master.section.marker ||= bar.section.marker;
        master.section.text ||= bar.section.text;
      }
      master.isDoubleBar ||= bar.isDoubleBar;
      for (const [offset, fermata] of bar.fermata ?? []) {
        if (!master.fermata?.has(offset)) master.addFermata(offset, fermata);
      }
    }

    master.tempoAutomations = mergeTempoAutomations(active, index, openingTempo);
    timeline.push({ master, pickup, key: concertKey(first, index) });
  }
  return timeline;
}

export function assignScoreIds(score) {
  let barId = 0;
  let voiceId = 0;
  let beatId = 0;
  let noteId = 0;
  for (const track of score.tracks) for (const staff of track.staves) for (const bar of staff.bars) {
    bar.id = barId++;
    for (const voice of bar.voices) {
      voice.id = voiceId++;
      for (const beat of voice.beats) {
        beat.id = beatId++;
        for (const note of beat.notes) note.id = noteId++;
      }
    }
  }
}
