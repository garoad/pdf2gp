import assert from 'node:assert/strict';
import test from 'node:test';
import { importer, model } from '@coderline/alphatab/core';
import { exportGuitarPro } from '../src/guitar-pro.mjs';
import { parseNotation } from '../src/notation.mjs';
import { loadStructuredScore } from '../src/structured-score.mjs';

function pianoSource(laterTempo = 111) {
  const attributes = `<attributes>
    <divisions>1</divisions><staves>2</staves>
    <key><fifths>-3</fifths><mode>minor</mode></key>
    <time><beats>4</beats><beat-type>4</beat-type></time>
    <clef number="1"><sign>G</sign><line>2</line></clef>
    <clef number="2"><sign>F</sign><line>4</line></clef>
  </attributes>`;
  const measure = (number, header, tempo, type, bass) => `<measure number="${number}">
    ${header}
    <direction><sound tempo="${tempo}"/></direction>
    <note>
      <pitch><step>C</step><octave>5</octave></pitch><duration>4</duration>
      <tie type="${type}"/><voice>1</voice><type>whole</type><staff>1</staff>
      <notations><tied type="${type}"/></notations>
    </note>
    <backup><duration>4</duration></backup>
    <note>
      <pitch><step>${bass}</step><octave>3</octave></pitch><duration>4</duration>
      <voice>2</voice><type>whole</type><staff>2</staff><notations><slur type="${type}"/></notations>
    </note>
  </measure>`;
  const xml = `<score-partwise version="4.0">
    <part-list><score-part id="P1"><part-name>Piano</part-name></score-part></part-list>
    <part id="P1">${measure(1, attributes, 83, 'start', 'G')}${measure(2, '', laterTempo, 'stop', 'A')}</part>
  </score-partwise>`;
  return loadStructuredScore(new TextEncoder().encode(xml), '피아노.musicxml');
}

test('keeps native staves, ties, slurs and concert keys when ordering and padding tracks', () => {
  const score = pianoSource();
  const source = { score, trackIndex: 0 };
  const parts = [
    { name: 'Vocal', instrument: 53, measures: parseNotation('C4/1\nD4/1\nE4/1') },
    { source },
    { name: 'Second piano', source },
  ];
  const bytes = exportGuitarPro({ title: '합주', tempo: 107, parts });
  const merged = importer.ScoreLoader.loadScoreFromBytes(bytes);
  assert.deepEqual(merged.tracks.map(track => [track.name, track.staves.length]), [
    ['Vocal', 1], ['Piano', 2], ['Second piano', 2],
  ]);
  assert.equal(merged.tempo, 107);
  assert.equal(merged.masterBars[1].tempoAutomation.value, 111);
  assert.equal(merged.tracks[0].staves[0].bars[0].keySignature, -3);
  assert.equal(score.tempo, 83);
  assert.equal(score.tracks[0].staves[0].bars.length, 2);

  for (const track of merged.tracks.slice(1)) {
    const [treble, bass] = track.staves;
    const [origin, destination] = treble.bars.slice(0, 2).map(bar => bar.voices[0].beats[0].notes[0]);
    assert.equal(destination.tieOrigin, origin);
    assert.equal(bass.bars[0].voices[0].beats[0].isLegatoOrigin, true);
    assert.equal(bass.bars[1].voices[0].beats[0].isLegatoDestination, true);
    assert.ok(track.staves.every(staff => staff.bars[2].voices[0].beats[0].isFullBarRest));
  }
});

test('reports the location of incompatible explicit tempo markings', () => {
  assert.throws(() => exportGuitarPro({ title: '합주', parts: [
    { name: 'Piano 1', source: { score: pianoSource(), trackIndex: 0 } },
    { name: 'Piano 2', source: { score: pianoSource(97), trackIndex: 0 } },
  ] }), /Piano 2 2마디.*템포/u);
});

test('keeps legacy bend curves present when they have more points than GPIF supports', () => {
  const sourceBytes = exportGuitarPro({ title: 'Guitar', parts: [
    { name: 'Guitar', instrument: 27, measures: parseNotation('3:10/1\n3:10/1') },
  ] });
  const score = loadStructuredScore(sourceBytes, 'guitar.gp');
  const [first, second] = score.tracks[0].staves[0].bars.map(bar => bar.voices[0].beats[0]);
  for (const [offset, value] of [[0, 0], [10, 2], [20, 4], [30, 4], [40, 4], [50, 2], [60, 0]]) {
    first.notes[0].addBendPoint(new model.BendPoint(offset, value));
  }
  for (const [offset, value] of [[0, 0], [10, 12], [20, 1], [30, 9], [40, 3], [50, 7], [60, 6]]) {
    second.notes[0].addBendPoint(new model.BendPoint(offset, value));
  }
  const bytes = exportGuitarPro({ title: '합주', parts: [{ source: { score, trackIndex: 0 } }] });
  const merged = importer.ScoreLoader.loadScoreFromBytes(bytes);
  const [release, complex] = merged.tracks[0].staves[0].bars.map(bar => bar.voices[0].beats[0].notes[0]);
  const curve = note => note.bendPoints.map(({ offset, value }) => [Math.round(offset), value]);
  assert.deepEqual(curve(release), [[0, 0], [20, 4], [40, 4], [60, 0]]);
  assert.deepEqual(curve(complex), [[0, 0], [10, 12], [10, 12], [60, 6]]);
  assert.equal(first.notes[0].bendPoints.length, 7);
  assert.equal(second.notes[0].bendPoints.length, 7);
});
