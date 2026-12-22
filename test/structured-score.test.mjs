import assert from 'node:assert/strict';
import test from 'node:test';
import { importer } from '@coderline/alphatab/core';
import { exportGuitarPro } from '../src/guitar-pro.mjs';
import { loadStructuredScore, previewStructuredScore } from '../src/structured-score.mjs';

test('preserves MusicXML performer, lyrics and chord changes inside a sustained note', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <score-partwise version="4.0">
    <identification><creator type="composer">작곡가</creator><creator type="performer">가수 &amp; Band</creator></identification>
    <part-list><score-part id="P1"><part-name>Vocal</part-name></score-part></part-list>
    <part id="P1">
      <measure number="1">
        <attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes>
        <harmony><root><root-step>B</root-step><root-alter>-1</root-alter></root><kind>major</kind>
          <bass><bass-step>D</bass-step></bass><offset>1</offset></harmony>
        <harmony><root><root-step>A</root-step><root-alter>-1</root-alter></root><kind>major</kind>
          <bass><bass-step>E</bass-step></bass><offset>2</offset></harmony>
        <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</duration><type>whole</type>
          <lyric number="1"><text>한글 🎵</text></lyric><lyric number="2"><text>風</text></lyric></note>
        <harmony><root><root-step>G</root-step></root><kind>dominant</kind><offset>-1</offset></harmony>
      </measure>
      <measure number="2"><note><rest measure="yes"/><duration>4</duration></note></measure>
    </part>
  </score-partwise>`;
  const score = loadStructuredScore(new TextEncoder().encode(xml), '가사.musicxml');
  const preview = previewStructuredScore(score, '가사.musicxml');
  assert.equal(preview.artist, '가수 & Band');
  assert.equal(preview.tempo, undefined);
  assert.deepEqual(preview.tracks[0].warnings, []);

  const bytes = exportGuitarPro({ title: preview.title, artist: preview.artist, parts: [{ source: { score, trackIndex: 0 } }] });
  const [staff] = importer.ScoreLoader.loadScoreFromBytes(bytes).tracks[0].staves;
  const melody = staff.bars[0].voices[0].beats[0];
  assert.equal(melody.duration, 1);
  assert.deepEqual(melody.lyrics.slice(0, 2), ['한글 🎵', '風']);
  const chords = staff.bars.flatMap(bar => bar.voices.flatMap(voice => voice.beats.filter(beat => beat.chord)
    .map(beat => [bar.index, beat.displayStart, beat.chord.name])));
  assert.deepEqual(chords, [[0, 960, 'Bb/D'], [0, 1920, 'Ab/E'], [0, 2880, 'G7']]);
});
